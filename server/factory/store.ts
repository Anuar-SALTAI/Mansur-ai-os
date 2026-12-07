import type { DatabaseSync } from 'node:sqlite'
import type { AgentCost, AgentRole } from '../../shared/agents.ts'
import type { FactoryCard, FactoryDetail, FactoryEvent, FactoryOverview, FactoryPassport, FactoryProposal, FactoryState, FactoryTrial, FactoryVersion } from '../../shared/factory.ts'
import type { ErrorCode } from '../../shared/protocol.ts'
import type { Billing, Reservation, Settlement } from '../billing.ts'
import { CoreError } from '../errors.ts'
import { builtinPassports, specializationKey } from './passport.ts'

export const factoryMigration = `
  CREATE TABLE factory_agents (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, specialty TEXT NOT NULL, builtin TEXT,
    state TEXT NOT NULL CHECK(state IN ('preparation','evaluation','admitted','paused','isolated','retired')),
    PRIMARY KEY(owner_id, id)
  );
  CREATE TABLE factory_versions (
    owner_id TEXT NOT NULL, agent_id TEXT NOT NULL, version TEXT NOT NULL, created_at INTEGER NOT NULL, passport TEXT NOT NULL,
    PRIMARY KEY(owner_id, agent_id, version),
    FOREIGN KEY(owner_id, agent_id) REFERENCES factory_agents(owner_id,id)
  );
  CREATE TABLE factory_proposals (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, specialty TEXT NOT NULL, reason TEXT NOT NULL, revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('proposed','approved','rejected')), created_at INTEGER NOT NULL,
    decided_at INTEGER, passport TEXT NOT NULL, PRIMARY KEY(owner_id,id)
  );
  CREATE UNIQUE INDEX factory_proposal_pending ON factory_proposals(owner_id,specialty) WHERE state = 'proposed';
  CREATE TABLE factory_trials (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, agent_id TEXT NOT NULL, version TEXT NOT NULL, sender_version TEXT NOT NULL,
    model TEXT NOT NULL, task TEXT NOT NULL, expected TEXT NOT NULL, budget_cents INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('running','completed','failed','cancelled','interrupted')),
    started_at INTEGER NOT NULL, finished_at INTEGER, result TEXT, error TEXT, PRIMARY KEY(owner_id,id),
    FOREIGN KEY(owner_id,agent_id,version) REFERENCES factory_versions(owner_id,agent_id,version)
  );
  CREATE UNIQUE INDEX factory_trial_running ON factory_trials(owner_id) WHERE state = 'running';
  CREATE INDEX factory_trial_agent ON factory_trials(owner_id,agent_id,started_at);
  CREATE TABLE factory_events (
    sequence INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL,
    agent TEXT NOT NULL, version TEXT, assignment TEXT, at INTEGER NOT NULL
  );
  CREATE INDEX factory_event_owner ON factory_events(owner_id,sequence);
`

type AgentRow = { id: string; version: string; builtin: AgentRole | null; state: FactoryState; passport: string }
type ProposalRow = Omit<FactoryProposal, 'passport'> & { passport: string }
type TrialRow = Omit<FactoryTrial, 'sender' | 'recipient' | 'cost' | 'result'> & { agent: string; version: string; senderVersion: string; result: string | null }
const total = `coalesce(sum(CASE WHEN c.state IN ('settled','reconciled') THEN c.cost_nanos ELSE 0 END),0) AS spent,
  coalesce(sum(CASE WHEN c.state IN ('reserved','unconfirmed') THEN c.reserved_nanos ELSE 0 END),0) AS held`
export const trialChargeGroup = (id: string) => 'factory:' + id
const agentColumns = 'a.id, a.version, a.state, a.builtin, v.passport'
const agentTables = 'factory_agents a JOIN factory_versions v ON v.owner_id=a.owner_id AND v.agent_id=a.id AND v.version=a.version'
const proposalColumns = 'id, reason, revision, state, created_at AS createdAt, decided_at AS decidedAt, passport'
const fromProposal = (row: ProposalRow) => ({ ...row, decidedAt: row.decidedAt ?? undefined, passport: JSON.parse(row.passport) as FactoryPassport })

export class FactoryStore {
  readonly db: DatabaseSync
  readonly billing: Billing
  constructor(db: DatabaseSync, billing: Billing) { this.db = db; this.billing = billing }

  #transaction<T>(work: () => T) {
    if (this.db.isTransaction) return work()
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = work(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  seed(owner: string) {
    for (const builtin of builtinPassports()) {
      const inserted = this.db.prepare("INSERT OR IGNORE INTO factory_agents VALUES (?,?,?,?,?,'admitted')")
        .run(owner, builtin.id, builtin.version, specializationKey(builtin.passport.specialization), builtin.id)
      if (inserted.changes) this.#version(owner, builtin.id, builtin.version, builtin.passport)
    }
  }

  #version(owner: string, id: string, version: string, passport: FactoryPassport) {
    this.db.prepare('INSERT INTO factory_versions VALUES (?,?,?,?,?)').run(owner, id, version, Date.now(), JSON.stringify(passport))
  }

  event(owner: string, actor: FactoryEvent['actor'], kind: FactoryEvent['kind'], agent: string, version?: string, assignment?: string) {
    this.db.prepare('INSERT INTO factory_events (owner_id,actor,kind,agent,version,assignment,at) VALUES (?,?,?,?,?,?,?)')
      .run(owner, actor, kind, agent, version ?? null, assignment ?? null, Date.now())
  }

  agents(owner: string) {
    return this.db.prepare(`SELECT ${agentColumns} FROM ${agentTables} WHERE a.owner_id=? ORDER BY a.builtin IS NULL,a.rowid`).all(owner) as AgentRow[]
  }

  agent(owner: string, id: string, version?: string) {
    const row = this.db.prepare(`SELECT ${agentColumns} FROM ${agentTables} WHERE a.owner_id=? AND a.id=?`).get(owner, id) as AgentRow | undefined
    if (!row) throw new CoreError('not_found')
    if (version !== undefined && row.version !== version) throw new CoreError('conflict')
    return row
  }

  proposals(owner: string) {
    return (this.db.prepare(`SELECT ${proposalColumns} FROM factory_proposals WHERE owner_id=? ORDER BY state!='proposed',created_at DESC LIMIT 80`)
      .all(owner) as ProposalRow[]).map(fromProposal)
  }

  pending(owner: string, key: string) {
    return this.db.prepare("SELECT id FROM factory_proposals WHERE owner_id=? AND specialty=? AND state='proposed'").get(owner, key)?.id as string | undefined
  }

  propose(owner: string, id: string, reason: string, passport: FactoryPassport) {
    return this.#transaction(() => {
      const key = specializationKey(passport.specialization)
      const previous = this.pending(owner, key)
      if (previous) return previous
      this.db.prepare("INSERT INTO factory_proposals VALUES (?,?,?,?,1,'proposed',?,NULL,?)")
        .run(owner, id, key, reason, Date.now(), JSON.stringify(passport))
      this.event(owner, 'master', 'proposed', id)
      return id
    })
  }

  decide(owner: string, id: string, revision: number, action: 'edit' | 'approve' | 'reject', passport?: FactoryPassport) {
    this.#transaction(() => {
      const row = this.db.prepare('SELECT state,revision,specialty FROM factory_proposals WHERE owner_id=? AND id=?').get(owner, id)
      if (!row) throw new CoreError('not_found')
      if (row.state !== 'proposed' || row.revision !== revision) throw new CoreError('conflict')
      if (passport) {
        const key = specializationKey(passport.specialization)
        const pending = this.pending(owner, key)
        if (pending && pending !== id) throw new CoreError('conflict')
        if (this.db.prepare("SELECT 1 FROM factory_agents WHERE owner_id=? AND specialty=? AND state!='retired'").get(owner, key))
          throw new CoreError('conflict')
        this.db.prepare('UPDATE factory_proposals SET passport=?,specialty=?,revision=revision+1 WHERE owner_id=? AND id=?')
          .run(JSON.stringify(passport), key, owner, id)
        if (action === 'approve') {
          this.db.prepare("INSERT INTO factory_agents VALUES (?,?,'1',?,NULL,'preparation')").run(owner, id, key)
          this.#version(owner, id, '1', passport)
        }
      }
      if (action !== 'edit') this.db.prepare('UPDATE factory_proposals SET state=?,decided_at=? WHERE owner_id=? AND id=?')
        .run(action === 'approve' ? 'approved' : 'rejected', Date.now(), owner, id)
      this.event(owner, 'owner', action === 'edit' ? 'edited' : action === 'approve' ? 'approved' : 'rejected', id, action === 'approve' ? '1' : undefined)
    })
  }

  revise(owner: string, id: string, previous: string, passport: FactoryPassport) {
    return this.#transaction(() => {
      const row = this.agent(owner, id, previous)
      if (row.builtin || !['preparation', 'paused', 'evaluation', 'admitted'].includes(row.state)) throw new CoreError('forbidden')
      if (row.passport === JSON.stringify(passport)) return previous
      const version = String(Number(previous) + 1)
      const key = specializationKey(passport.specialization)
      if (this.db.prepare("SELECT 1 FROM factory_agents WHERE owner_id=? AND id!=? AND specialty=? AND state!='retired'").get(owner, id, key))
        throw new CoreError('conflict')
      this.#version(owner, id, version, passport)
      this.db.prepare('UPDATE factory_agents SET version=?,specialty=?,state=? WHERE owner_id=? AND id=?').run(version, key, row.state === 'paused' ? 'paused' : 'preparation', owner, id)
      this.event(owner, 'owner', 'revised', id, version)
      return version
    })
  }

  transition(owner: string, id: string, version: string, action: 'pause' | 'isolate' | 'retire' | 'resume') {
    this.#transaction(() => {
      const row = this.agent(owner, id, version)
      const transitions = {
        pause: { from: ['preparation', 'evaluation', 'admitted'], to: 'paused', event: 'paused' },
        isolate: { from: ['preparation', 'paused', 'evaluation', 'admitted'], to: 'isolated', event: 'isolated' },
        retire: { from: ['preparation', 'paused', 'isolated', 'evaluation', 'admitted'], to: 'retired', event: 'retired' },
        resume: { from: ['paused'], to: 'preparation', event: 'resumed' },
      } as const
      const choice = transitions[action]
      if (row.builtin || !(choice.from as readonly string[]).includes(row.state)) throw new CoreError('forbidden')
      this.db.prepare('UPDATE factory_agents SET state=? WHERE owner_id=? AND id=?').run(choice.to, owner, id)
      this.event(owner, 'owner', choice.event, id, version)
    })
  }

  active(owner: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM factory_trials WHERE owner_id=? AND state='running'").get(owner))
  }

  start(owner: string, assignment: Pick<FactoryTrial, 'id' | 'sender' | 'recipient' | 'model' | 'task' | 'expected' | 'budgetCents'>) {
    this.#transaction(() => {
      const row = this.agent(owner, assignment.recipient.id, assignment.recipient.version)
      if (row.builtin || row.state !== 'preparation') throw new CoreError('forbidden')
      if (this.active(owner)) throw new CoreError('busy')
      if (this.db.prepare('SELECT 1 FROM factory_trials WHERE owner_id=? AND id=?').get(owner, assignment.id)) throw new CoreError('conflict')
      this.db.prepare("INSERT INTO factory_trials VALUES (?,?,?,?,?,?,?,?,?,'running',?,NULL,NULL,NULL)")
        .run(owner, assignment.id, row.id, row.version, assignment.sender.version, assignment.model, assignment.task, assignment.expected,
          assignment.budgetCents, Date.now())
      this.event(owner, 'master', 'assigned', row.id, row.version, assignment.id)
    })
  }

  reserve(owner: string, job: Pick<FactoryTrial, 'id' | 'recipient'>, reservation: Reservation, check: () => void) {
    return this.#transaction(() => {
      check()
      const group = trialChargeGroup(job.id)
      const charge = this.billing.reserve(owner, group, job.id, { ...reservation, group })
      this.event(owner, 'runtime', 'reserved', job.recipient.id, job.recipient.version, job.id)
      return charge
    })
  }

  finish(owner: string, job: Pick<FactoryTrial, 'id' | 'recipient'>, state: 'completed' | 'cancelled' | 'failed', result?: FactoryTrial['result'],
    error?: ErrorCode, settlement?: Settlement) {
    this.#transaction(() => {
      if (settlement !== undefined) this.billing.finish(trialChargeGroup(job.id), job.id, settlement)
      this.db.prepare("UPDATE factory_trials SET state=?,result=?,error=?,finished_at=? WHERE owner_id=? AND id=? AND state='running'")
        .run(state, result ? JSON.stringify(result) : null, error ?? null, Date.now(), owner, job.id)
      this.event(owner, 'runtime', state, job.recipient.id, job.recipient.version, job.id)
    })
  }

  #taskCounts(owner: string, table: 'agent_tasks' | 'factory_trials') {
    return this.db.prepare(`SELECT count(*) FILTER(WHERE state='running') AS active,
      count(*) FILTER(WHERE state='completed') AS completed FROM ${table} WHERE owner_id=?`).get(owner) as FactoryOverview['production']
  }

  totals(owner: string) {
    const production = this.#taskCounts(owner, 'agent_tasks')
    const academy = this.db.prepare(`SELECT count(*) FILTER(WHERE state='running') AS active,
      count(*) FILTER(WHERE state='completed') AS completed FROM academy_runs WHERE owner_id=? AND phase='production'`)
      .get(owner) as FactoryOverview['production']
    return { trials: this.#taskCounts(owner, 'factory_trials'),
      production: { active: production.active + academy.active, completed: production.completed + academy.completed },
      pending: this.db.prepare("SELECT count(*) AS amount FROM factory_proposals WHERE owner_id=? AND state='proposed'").get(owner)?.amount as number,
      cost: this.db.prepare(`SELECT ${total} FROM model_charges c WHERE owner_id=? AND
        (conversation_id LIKE 'agent:%' OR conversation_id LIKE 'factory:%' OR conversation_id LIKE 'academy:%')`).get(owner) as AgentCost }
  }

  cardMetrics(owner: string, id: string, builtin?: AgentRole) {
    if (builtin) return {
      active: this.db.prepare("SELECT count(*) AS amount FROM agent_assignments a JOIN agent_tasks t ON t.id=a.task_id WHERE t.owner_id=? AND a.role=? AND a.state='running'")
        .get(owner, builtin)?.amount as number,
      cost: this.db.prepare(`SELECT ${total} FROM agent_assignments a JOIN agent_tasks t ON t.id=a.task_id
        JOIN agent_operations o ON o.assignment_id=a.id JOIN model_charges c ON c.conversation_id='agent:'||t.id AND c.turn_id=o.id AND c.owner_id=t.owner_id
        WHERE t.owner_id=? AND a.role=?`).get(owner, builtin) as AgentCost,
    }
    return {
      active: this.db.prepare(`SELECT
        (SELECT count(*) FROM factory_trials WHERE owner_id=? AND agent_id=? AND state='running') +
        (SELECT count(*) FROM academy_runs WHERE owner_id=? AND agent=? AND state='running') AS amount`).get(owner, id, owner, id)?.amount as number,
      cost: this.db.prepare(`SELECT ${total} FROM model_charges c WHERE c.owner_id=? AND c.conversation_id IN (
        SELECT 'factory:'||id FROM factory_trials WHERE owner_id=c.owner_id AND agent_id=?
        UNION ALL SELECT 'academy:'||id FROM academy_runs WHERE owner_id=c.owner_id AND agent=?)`).get(owner, id, id) as AgentCost,
    }
  }

  activity(owner: string) {
    return this.db.prepare(`SELECT agent,version,state,report FROM (
      SELECT agent_id AS agent,version,state,result AS report,started_at AS at FROM factory_trials
        WHERE owner_id=? AND state IN ('running','completed')
      UNION ALL
      SELECT 'master',coalesce((SELECT version FROM agent_assignments a WHERE a.task_id=t.id ORDER BY a.rowid LIMIT 1),'0.6.1'),
        state,report,created_at FROM agent_tasks t WHERE owner_id=? AND state IN ('running','completed')
    ) ORDER BY state='running' DESC, at DESC LIMIT 5`).all(owner, owner) as
      { agent: string; version: string; state: 'running' | 'completed'; report: string | null }[]
  }

  events(owner: string) {
    return this.db.prepare('SELECT at,actor,kind,agent,version,assignment FROM factory_events WHERE owner_id=? ORDER BY sequence DESC LIMIT 60')
      .all(owner) as FactoryEvent[]
  }

  detail(owner: string, card: FactoryCard): FactoryDetail {
    const versions = (this.db.prepare('SELECT version,created_at AS createdAt,passport FROM factory_versions WHERE owner_id=? AND agent_id=? ORDER BY rowid DESC')
      .all(owner, card.id) as (Omit<FactoryVersion, 'passport'> & { passport: string })[])
      .map(({ passport, ...version }) => ({ ...version, passport: JSON.parse(passport) as FactoryPassport }))
    const rows = this.db.prepare(`SELECT id,agent_id AS agent,version,sender_version AS senderVersion,model,task,expected,budget_cents AS budgetCents,state,
      started_at AS startedAt,finished_at AS finishedAt,result,error FROM factory_trials WHERE owner_id=? AND agent_id=? ORDER BY started_at DESC LIMIT 40`)
      .all(owner, card.id) as TrialRow[]
    const trials = rows.map(({ agent, version, senderVersion, result, ...row }): FactoryTrial => ({
      ...row, sender: { id: 'master', version: senderVersion }, recipient: { id: agent, version },
      finishedAt: row.finishedAt ?? undefined, error: row.error ?? undefined, result: result ? JSON.parse(result) as FactoryTrial['result'] : undefined,
      cost: this.db.prepare(`SELECT ${total} FROM model_charges c WHERE c.owner_id=? AND c.conversation_id=?`).get(owner, trialChargeGroup(row.id)) as AgentCost,
    }))
    const production = card.builtin ? this.db.prepare(`SELECT a.task_id AS task,a.version,a.phase,a.model,a.state FROM agent_assignments a
      JOIN agent_tasks t ON t.id=a.task_id WHERE t.owner_id=? AND a.role=? ORDER BY a.rowid DESC LIMIT 40`)
      .all(owner, card.builtin) as FactoryDetail['production'] : []
    return { card, versions, trials, production }
  }
}

export function interruptFactory(db: DatabaseSync) {
  const at = Date.now()
  db.prepare(`INSERT INTO factory_events(owner_id,actor,kind,agent,version,assignment,at)
    SELECT owner_id,'runtime','interrupted',agent_id,version,id,? FROM factory_trials WHERE state='running'`).run(at)
  db.prepare("UPDATE factory_trials SET state='interrupted',finished_at=? WHERE state='running'").run(at)
}

export function suspendRestoredFactory(db: DatabaseSync) {
  interruptFactory(db)
  db.prepare(`INSERT INTO factory_events(owner_id,actor,kind,agent,version,at)
    SELECT owner_id,'runtime','restored',id,version,? FROM factory_agents WHERE builtin IS NULL AND state IN ('preparation','evaluation','admitted')`).run(Date.now())
  db.exec("UPDATE factory_agents SET state='paused' WHERE builtin IS NULL AND state IN ('preparation','evaluation','admitted')")
}
