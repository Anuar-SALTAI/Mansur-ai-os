import { randomUUID } from 'node:crypto'
import type { AccountabilityStore } from '../accountability/store.ts'
import type { DatabaseSync } from 'node:sqlite'
import { agentRoles, agentVersions, defaultAgentPreferences, type AgentAssignment, type AgentCard, type AgentControl, type AgentCost,
  type AgentEvidence, type AgentModelDiagnostics, type AgentOperation, type AgentPhase, type AgentPlan, type AgentPreferences, type AgentReport, type AgentRequest,
  type AgentReview, type AgentRole, type AgentTask, type AgentTurnProgress, type TaskState } from '../../shared/agents.ts'
import type { MemoryEntry } from '../../shared/persistent-memory.ts'
import type { ErrorCode } from '../../shared/protocol.ts'
import type { Billing, Reservation, Settlement } from '../billing.ts'
import { NANOS_PER_CENT } from '../tariffs.ts'
import { CoreError } from '../errors.ts'

export const agentMigration = `
  CREATE TABLE agent_controls (owner_id TEXT NOT NULL, role TEXT NOT NULL, state TEXT NOT NULL, until_at INTEGER,
    revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(owner_id, role));
  CREATE TABLE agent_tasks (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, goal TEXT NOT NULL,
    state TEXT NOT NULL, error TEXT, budget_cents INTEGER NOT NULL, created_at INTEGER NOT NULL, role_budgets TEXT NOT NULL, plan TEXT, review TEXT, report TEXT);
  CREATE INDEX agent_task_owner ON agent_tasks(owner_id, created_at DESC);
  CREATE UNIQUE INDEX agent_task_active ON agent_tasks(owner_id) WHERE state = 'running';
  CREATE TABLE agent_assignments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
    role TEXT NOT NULL, phase TEXT NOT NULL, version TEXT NOT NULL, model TEXT NOT NULL, state TEXT NOT NULL, error TEXT, result TEXT);
  CREATE TABLE agent_operations (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES agent_assignments(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, state TEXT NOT NULL);
  CREATE TABLE agent_evidence (task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
    assignment_id TEXT NOT NULL REFERENCES agent_assignments(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, source TEXT NOT NULL, excerpt TEXT NOT NULL, PRIMARY KEY(task_id, number));
  CREATE TABLE agent_memory_refs (task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
    assignment_id TEXT NOT NULL REFERENCES agent_assignments(id) ON DELETE CASCADE,
    memory_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(task_id, memory_id));
  CREATE TABLE agent_audit (sequence INTEGER PRIMARY KEY, owner_id TEXT NOT NULL,
    task_id TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE, role TEXT, subject TEXT NOT NULL, event TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX agent_audit_task ON agent_audit(task_id, sequence);
`

export const agentDiagnosticsMigration = 'ALTER TABLE agent_operations ADD COLUMN diagnostics TEXT;'

export const coordinationMigration = `
  CREATE TABLE agent_preferences (owner_id TEXT PRIMARY KEY, config TEXT NOT NULL);
  ALTER TABLE turns ADD COLUMN agent_task_id TEXT;
  ALTER TABLE turns ADD COLUMN agent_proposal INTEGER NOT NULL DEFAULT 0;
`

type ControlRow = { state: 'active' | 'paused' | 'revoked'; until_at: number | null; revision: number }
type TaskRow = Pick<AgentTask, 'id' | 'goal' | 'state' | 'createdAt' | 'budgetCents' | 'conversation'> &
  { roleBudgets: string; plan: string | null; review: string | null; report: string | null; error: ErrorCode | null }
const fields = 'id, conversation_id AS conversation, goal, state, error, budget_cents AS budgetCents, created_at AS createdAt, role_budgets AS roleBudgets, plan, review, report'
const unpack = <T>(value: string | null) => value ? JSON.parse(value) as T : undefined
export const agentChargeGroup = (task: string) => 'agent:' + task
const matchingTaskCharge = "c.conversation_id = 'agent:' || a.task_id"
const chargeColumns = `coalesce(sum(CASE WHEN c.state IN ('settled','reconciled') THEN c.cost_nanos ELSE 0 END), 0) AS spent,
  coalesce(sum(CASE WHEN c.state IN ('reserved','unconfirmed') THEN c.reserved_nanos ELSE 0 END), 0) AS held`

export class AgentStore {
  readonly #db: DatabaseSync
  readonly #billing: Billing
  readonly #accountability?: AccountabilityStore
  constructor(db: DatabaseSync, billing: Billing, accountability?: AccountabilityStore) {
    this.#db = db
    this.#billing = billing
    this.#accountability = accountability
  }

  #atomic<T>(write: () => T) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #control(owner: string, role: AgentRole | 'system') {
    return this.#db.prepare('SELECT state, until_at, revision FROM agent_controls WHERE owner_id = ? AND role = ?')
      .get(owner, role) as ControlRow | undefined
  }

  generation(owner: string, role: AgentRole) { return this.#control(owner, role)?.revision ?? 0 }
  halted(owner: string) { return this.#control(owner, 'system')?.state === 'paused' }

  roles(owner: string): AgentCard[] {
    return agentRoles.map((id) => {
      const grant = this.#control(owner, id)
      const until = grant?.until_at ?? undefined
      const state = grant?.state ?? 'active'
      return { id, version: agentVersions[id], state: state === 'active' && until !== undefined && until <= Date.now() ? 'expired' : state, until }
    })
  }

  allowed(owner: string, role: AgentRole, generation: number) {
    if (this.halted(owner) || this.#accountability?.held(owner,role)) return false
    const row = this.#control(owner, role)
    return (row?.revision ?? 0) === generation && (!row || row.state === 'active' && (row.until_at === null || row.until_at > Date.now()))
  }

  change(owner: string, control: Exclude<AgentControl, { action: 'cancel' }>) {
    if (control.action === 'stop' || control.action === 'resume') {
      return this.#atomic(() => this.#set(owner, 'system', control.action === 'stop' ? 'paused' : 'active', null, control.action))
    }
    if (!('role' in control)) throw new CoreError('invalid_request')
    const { action, role, hours } = control
    const state = action === 'activate' ? 'active' : action === 'pause' ? 'paused' : 'revoked'
    this.#atomic(() => this.#set(owner, role, state, hours === undefined ? null : Date.now() + hours * 3_600_000, action))
  }

  #set(owner: string, role: AgentRole | 'system', state: ControlRow['state'], until: number | null, event: string) {
    this.#db.prepare(`INSERT INTO agent_controls VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(owner_id, role) DO UPDATE SET state = excluded.state, until_at = excluded.until_at, revision = revision + 1`).run(owner, role, state, until)
    this.audit(owner, null, role === 'system' ? null : role, 'owner', event)
  }

  audit(owner: string, task: string | null, role: AgentRole | null, subject: string, event: string) {
    this.#db.prepare('INSERT INTO agent_audit (owner_id, task_id, role, subject, event, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(owner, task, role, subject, event, Date.now())
  }

  row(owner: string, id: string) {
    return this.#db.prepare(`SELECT ${fields} FROM agent_tasks WHERE owner_id = ? AND id = ?`).get(owner, id) as TaskRow | undefined
  }

  recent(owner: string) {
    return this.#db.prepare('SELECT id, goal, state, created_at AS createdAt FROM agent_tasks WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 30')
      .all(owner) as AgentTaskSummary[]
  }

  active(owner: string) { return this.#db.prepare("SELECT id FROM agent_tasks WHERE owner_id = ? AND state = 'running'").get(owner)?.id as string | undefined }

  preferences(owner: string): AgentPreferences {
    const stored = this.#db.prepare('SELECT config FROM agent_preferences WHERE owner_id = ?').get(owner)
    return stored ? JSON.parse(String(stored.config)) as AgentPreferences : defaultAgentPreferences
  }

  setPreferences(owner: string, settings: AgentPreferences) {
    this.#atomic(() => {
      this.#db.prepare(`INSERT INTO agent_preferences VALUES (?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET config = excluded.config`).run(owner, JSON.stringify(settings))
      this.audit(owner, null, null, 'preferences', 'changed')
    })
    return settings
  }

  progress(owner: string, id: string): AgentTurnProgress | undefined {
    const task = this.#db.prepare('SELECT error FROM agent_tasks WHERE owner_id = ? AND id = ?').get(owner, id)
    if (!task) return
    const step = this.#db.prepare('SELECT role, phase FROM agent_assignments WHERE task_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(id) as Pick<AgentTurnProgress, 'role' | 'phase'> | undefined
    return { ...step, cost: this.cost(owner, id), error: (task.error ?? undefined) as ErrorCode | undefined }
  }

  create(owner: string, request: AgentRequest, writeTurn?: () => void) {
    this.#atomic(() => {
      if (this.active(owner) !== undefined) throw new CoreError('busy')
      this.#db.prepare("INSERT INTO agent_tasks (id, owner_id, conversation_id, goal, state, budget_cents, created_at, role_budgets) VALUES (?, ?, ?, ?, 'running', ?, ?, ?)")
        .run(request.id, owner, request.conversation, request.goal, request.budgetCents, Date.now(), JSON.stringify(request.roleBudgets ?? {}))
      writeTurn?.()
      this.audit(owner, request.id, null, 'owner', 'started')
    })
  }

  beginAssignment(owner: string, task: string, role: AgentRole, phase: AgentPhase, model: string) {
    return this.#atomic(() => {
      const id = randomUUID()
      this.#db.prepare("INSERT INTO agent_assignments (id, task_id, role, phase, version, model, state) VALUES (?, ?, ?, ?, ?, ?, 'running')")
        .run(id, task, role, phase, agentVersions[role], model)
      this.audit(owner, task, role, phase, 'assigned')
      return id
    })
  }

  closeAssignment(owner: string, task: string, id: string, role: AgentRole, phase: AgentPhase, state: TaskState, result?: unknown, error?: ErrorCode) {
    this.#atomic(() => {
      const packed = result === undefined ? null : JSON.stringify(result)
      this.#db.prepare('UPDATE agent_assignments SET state = ?, result = ?, error = ? WHERE id = ?').run(state, packed, error ?? null, id)
      if (state === 'completed' && (phase === 'plan' || phase === 'review' || phase === 'report')) {
        this.#db.prepare(`UPDATE agent_tasks SET ${phase} = ? WHERE id = ? AND owner_id = ?`).run(packed, task, owner)
      }
      this.audit(owner, task, role, phase, state)
    })
  }

  end(owner: string, id: string, state: TaskState, error?: ErrorCode, writeTurn?: () => void) {
    this.#atomic(() => {
      this.#db.prepare("UPDATE agent_tasks SET state = ?, error = ? WHERE owner_id = ? AND id = ? AND state = 'running'")
        .run(state, error ?? null, owner, id)
      writeTurn?.()
      this.audit(owner, id, 'master', 'task', state)
    })
  }

  recoverReport(owner: string, id: string, writeTurn: () => void) {
    return this.#atomic(() => {
      const recovered = this.#db.prepare(`UPDATE agent_tasks SET state='completed',error=NULL
        WHERE owner_id=? AND id=? AND state='interrupted' AND report IS NOT NULL
        AND EXISTS (SELECT 1 FROM agent_assignments WHERE task_id=? AND phase='report' AND state='completed')`)
        .run(owner, id, id)
      if (!recovered.changes) return false
      writeTurn()
      this.audit(owner, id, 'master', 'report', 'recovered')
      return true
    })
  }

  operation(owner: string, task: string, assignment: string, role: AgentRole, id: string, kind: string,
    state: AgentOperation['state'], settlement?: Settlement, diagnostics?: AgentModelDiagnostics) {
    this.#atomic(() => {
      this.#db.prepare(`INSERT INTO agent_operations (id, assignment_id, kind, state, diagnostics) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET state = excluded.state, diagnostics = excluded.diagnostics`)
        .run(id, assignment, kind, state, diagnostics ? JSON.stringify(diagnostics) : null)
      if (settlement !== undefined) this.#billing.finish(agentChargeGroup(task), id, settlement)
      this.audit(owner, task, role, kind, state)
    })
  }

  reserve(owner: string, task: string, assignment: string, role: AgentRole, id: string, kind: string, reservation: Reservation, check?: () => void) {
    return this.#atomic(() => {
      const current = this.row(owner, task)
      if (!current || current.state !== 'running') throw new CoreError('conflict')
      check?.()
      const group = agentChargeGroup(task)
      const paymentGroup = reservation.group ?? group
      if (this.#billing.unconfirmedInGroup(owner, paymentGroup)) throw new CoreError('budget_limit')
      this.checkBudget(owner, current, role, kind, reservation.maxNanos)
      const charge = this.#billing.reserve(owner, group, id, { ...reservation, group: paymentGroup })
      this.#db.prepare("UPDATE agent_operations SET state = 'started' WHERE id = ? AND assignment_id = ?").run(id, assignment)
      this.audit(owner, task, role, kind, 'reserved')
      return charge
    })
  }

  checkBudget(owner: string, task: TaskRow, role: AgentRole, kind: string, amount: number) {
    const caps = JSON.parse(task.roleBudgets) as Partial<Record<AgentRole, number>>
    const taskCost = this.cost(owner, task.id)
    const roleCost = this.#db.prepare(`SELECT ${chargeColumns} FROM agent_assignments a
      JOIN agent_operations o ON o.assignment_id = a.id JOIN model_charges c ON ${matchingTaskCharge} AND c.turn_id = o.id
      WHERE a.task_id = ? AND a.role = ? AND c.owner_id = ?`).get(task.id, role, owner) as AgentCost
    const remaining = Math.min(task.budgetCents * NANOS_PER_CENT - taskCost.spent - taskCost.held,
      (caps[role] ?? task.budgetCents) * NANOS_PER_CENT - roleCost.spent - roleCost.held)
    if (amount > remaining) throw new CoreError('budget_limit', {
      scope: 'request', stage: kind === 'web.search' ? 'search' : 'text', requiredNanos: amount, availableNanos: Math.max(0, remaining),
    })
  }

  recordEvidence(task: string, assignment: string, evidence: readonly AgentEvidence[]) {
    this.#atomic(() => {
      const insert = this.#db.prepare('INSERT INTO agent_evidence VALUES (?, ?, ?, ?, ?)')
      for (const item of evidence) insert.run(task, assignment, item.id, JSON.stringify(item.source), item.text)
    })
  }

  recordMemories(task: string, assignment: string, entries: readonly MemoryEntry[]) {
    this.#atomic(() => {
      const insert = this.#db.prepare('INSERT INTO agent_memory_refs VALUES (?, ?, ?, ?)')
      for (const entry of entries) insert.run(task, assignment, entry.id, entry.revision)
    })
  }

  memoryRefs(task: string) {
    return this.#db.prepare('SELECT memory_id AS id, revision FROM agent_memory_refs WHERE task_id = ?').all(task) as { id: string; revision: number }[]
  }

  cost(owner: string, task: string) {
    const { spent, held } = this.#db.prepare(`SELECT ${chargeColumns} FROM model_charges c WHERE c.owner_id = ? AND c.conversation_id = ?`)
      .get(owner, agentChargeGroup(task)) as AgentCost
    return { spent, held }
  }

  detail(owner: string, id: string): AgentTask | undefined {
    const row = this.row(owner, id)
    if (!row) return
    const assignments = this.#db.prepare(`SELECT a.id, a.role, a.phase, a.version, a.model, a.state, a.error, ${chargeColumns}
      FROM agent_assignments a LEFT JOIN agent_operations o ON o.assignment_id = a.id
      LEFT JOIN model_charges c ON ${matchingTaskCharge} AND c.turn_id = o.id AND c.owner_id = ?
      WHERE a.task_id = ? GROUP BY a.id ORDER BY a.rowid`).all(owner, id) as (Omit<AgentAssignment, 'cost'> & AgentCost)[]
    const operations = this.#db.prepare(`SELECT o.id, o.assignment_id AS assignment, o.kind, o.state, o.diagnostics, ${chargeColumns}
      FROM agent_operations o JOIN agent_assignments a ON a.id = o.assignment_id
      LEFT JOIN model_charges c ON ${matchingTaskCharge} AND c.turn_id = o.id AND c.owner_id = ?
      WHERE a.task_id = ? GROUP BY o.id ORDER BY o.rowid`).all(owner, id) as (Omit<AgentOperation, 'cost' | 'diagnostics'> & AgentCost & { diagnostics: string | null })[]
    const evidence = this.#db.prepare('SELECT number AS id, source, excerpt AS text FROM agent_evidence WHERE task_id = ? ORDER BY number')
      .all(id) as { id: number; source: string; text: string }[]
    const { plan, review, report, error, roleBudgets: _roleBudgets, ...summary } = row
    return { ...summary, error: error ?? undefined,
      plan: unpack<AgentPlan>(plan), review: unpack<AgentReview>(review), report: unpack<AgentReport>(report),
      assignments: assignments.map(({ spent, held, ...item }) => ({ ...item, cost: { spent, held } })),
      operations: operations.map(({ spent, held, diagnostics, ...item }) => ({ ...item, cost: { spent, held },
        diagnostics: unpack<AgentModelDiagnostics>(diagnostics) })),
      evidence: evidence.map(({ source, ...item }) => ({ ...item, source: JSON.parse(source) as AgentEvidence['source'] })),
      memories: [], cost: this.cost(owner, id) }
  }
}

type AgentTaskSummary = Pick<AgentTask, 'id' | 'goal' | 'state' | 'createdAt'>

export function interruptAgentWork(db: DatabaseSync) {
  db.exec(`
    INSERT INTO agent_audit (owner_id, task_id, role, subject, event, at)
      SELECT owner_id, id, 'master', 'task', 'interrupted', unixepoch() * 1000 FROM agent_tasks WHERE state = 'running';
    UPDATE agent_operations SET state = 'interrupted' WHERE state = 'started';
    UPDATE agent_assignments SET state = 'interrupted' WHERE state = 'running';
    UPDATE agent_tasks SET state = 'interrupted' WHERE state = 'running';
    UPDATE turns SET status = 'interrupted' WHERE agent_task_id IS NOT NULL AND status = 'running';
  `)
}

export function suspendRestoredAgents(db: DatabaseSync, owner: string) {
  interruptAgentWork(db)
  const change = db.prepare(`INSERT INTO agent_controls VALUES (?, ?, ?, NULL, 1)
    ON CONFLICT(owner_id, role) DO UPDATE SET state = excluded.state, until_at = NULL, revision = revision + 1`)
  for (const role of agentRoles) change.run(owner, role, 'revoked')
  change.run(owner, 'system', 'paused')
  db.prepare(`UPDATE agent_preferences SET config = json_set(config, '$.mode', 'suggest', '$.autoCloud', json('false'), '$.autoWeb', json('false'))
    WHERE owner_id = ?`).run(owner)
}
