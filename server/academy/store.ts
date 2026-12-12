import type { AccountabilityStore } from '../accountability/store.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentCost } from '../../shared/agents.ts'
import type { AcademyCase, AcademyCorpus, AcademyEvent, AcademyEventKind, AcademyGrant, AcademyPhase, AcademyProgram, AcademyProgress,
  AcademyResult, AcademyRun, MaterialInput, MaterialRef, StudyMaterial } from '../../shared/academy.ts'
import type { AgentAddress } from '../../shared/factory.ts'
import { MOCK_MODEL, type ErrorCode } from '../../shared/protocol.ts'
import type { Billing, Reservation, Settlement } from '../billing.ts'
import { AcademyError,CoreError } from '../errors.ts'
import { NANOS_PER_CENT } from '../tariffs.ts'

export const academyMigration = `
  CREATE TABLE academy_programs (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL, agent_version TEXT NOT NULL, version INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('draft','approved','superseded')), created INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(owner_id,id), UNIQUE(owner_id,agent,version),
    FOREIGN KEY(owner_id,agent,agent_version) REFERENCES factory_versions(owner_id,agent_id,version)
  );
  CREATE UNIQUE INDEX academy_program_active ON academy_programs(owner_id,agent) WHERE state='approved';
  CREATE TABLE academy_materials (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('proposed','verified','revoked')),
    origin TEXT NOT NULL, created INTEGER NOT NULL, checked INTEGER, data TEXT NOT NULL, PRIMARY KEY(owner_id,id,version)
  );
  CREATE TABLE academy_corpora (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, program TEXT NOT NULL, version INTEGER NOT NULL, created INTEGER NOT NULL, cases TEXT NOT NULL,
    PRIMARY KEY(owner_id,id), UNIQUE(owner_id,program,version), FOREIGN KEY(owner_id,program) REFERENCES academy_programs(owner_id,id)
  );
  CREATE TABLE academy_runs (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, program TEXT NOT NULL, agent TEXT NOT NULL, agent_version TEXT NOT NULL,
    model TEXT NOT NULL, phase TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('running','completed','failed','cancelled','interrupted')),
    started INTEGER NOT NULL, corpus TEXT, exercise INTEGER, budget INTEGER NOT NULL, result TEXT, error TEXT, PRIMARY KEY(owner_id,id),
    FOREIGN KEY(owner_id,program) REFERENCES academy_programs(owner_id,id)
  );
  CREATE UNIQUE INDEX academy_one_run ON academy_runs(owner_id) WHERE state='running';
  CREATE INDEX academy_run_program ON academy_runs(owner_id,program,started);
  CREATE TABLE academy_operations (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, run TEXT NOT NULL, phase TEXT NOT NULL, model TEXT NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(owner_id,id), FOREIGN KEY(owner_id,run) REFERENCES academy_runs(owner_id,id)
  );
  CREATE INDEX academy_operation_run ON academy_operations(owner_id,run);
  CREATE TABLE academy_grants (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL, agent_version TEXT NOT NULL, exam TEXT NOT NULL,
    program TEXT NOT NULL, model TEXT NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL, budget INTEGER NOT NULL,
    cloud INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','expired','revoked')),
    PRIMARY KEY(owner_id,id), UNIQUE(owner_id,exam), FOREIGN KEY(owner_id,exam) REFERENCES academy_runs(owner_id,id)
  );
  CREATE UNIQUE INDEX academy_grant_active ON academy_grants(owner_id,agent) WHERE state='active';
  CREATE TABLE academy_events (
    sequence INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, agent TEXT,
    version TEXT, reference TEXT NOT NULL, detail TEXT
  );
  CREATE INDEX academy_event_owner ON academy_events(owner_id,sequence);
`

type ProgramData = Omit<AcademyProgram, 'id' | 'agent' | 'version' | 'state' | 'createdAt'>
type ProgramRow = { id: string; agent: string; agentVersion: string; version: number; state: AcademyProgram['state']; createdAt: number; data: string }
const programColumns = 'id,agent,agent_version AS agentVersion,version,state,created AS createdAt,data'
const asProgram = ({ agent, agentVersion, data, ...row }: ProgramRow): AcademyProgram =>
  ({ ...JSON.parse(data) as ProgramData, ...row, agent: { id: agent, version: agentVersion } })
type MaterialRow = { id: string; version: number; origin: string; status: StudyMaterial['status']; createdAt: number; checkedAt: number | null; data: string }
const materialColumns = 'id,version,origin,status,created AS createdAt,checked AS checkedAt,data'
const asMaterial = ({ data, checkedAt, ...row }: MaterialRow): StudyMaterial =>
  ({ ...JSON.parse(data) as MaterialInput, ...row, checkedAt: checkedAt ?? undefined })
type GrantRow = Omit<AcademyGrant,'agent'|'cloud'> & { agent: string; version: string; cloud: number }
const grantColumns = 'id,agent,agent_version AS version,exam,program,model,issued AS issuedAt,expires AS expiresAt,budget AS budgetCents,cloud,state'
const asGrant = ({ agent, version, cloud, ...row }: GrantRow): AcademyGrant => ({ ...row, cloud: cloud === 1, agent: { id: agent, version } })
type RunRecord = Pick<AcademyRun,'id'|'program'|'agent'|'model'|'phase'|'budgetCents'|'corpus'|'exercise'>
type RunRow = Omit<AcademyRun,'agent'|'result'|'cost'> & AgentCost & { agent: string; version: string; result: string | null }
const charges = `coalesce(sum(CASE WHEN c.state IN ('settled','reconciled') THEN c.cost_nanos ELSE 0 END),0) AS spent,
  coalesce(sum(CASE WHEN c.state IN ('reserved','unconfirmed') THEN c.reserved_nanos ELSE 0 END),0) AS held`
const costJoin = `FROM academy_runs r LEFT JOIN academy_operations o ON r.owner_id=o.owner_id AND r.id=o.run
  LEFT JOIN model_charges c ON c.owner_id=o.owner_id AND c.conversation_id='academy:'||r.id AND c.turn_id=o.id`
const runFields = `r.id,r.program,r.agent,r.agent_version AS version,r.model,r.phase,r.state,r.started AS 'when',r.corpus,r.exercise,
  r.budget AS budgetCents,r.result,r.error,${charges}`
const asRun = ({ agent, version, result, spent, held, ...row }: RunRow): AcademyRun => ({ ...row, agent: { id: agent, version },
  corpus: row.corpus ?? undefined, exercise: row.exercise ?? undefined, error: row.error ?? undefined,
  cost: { spent, held }, result: result ? JSON.parse(result) as AcademyResult : undefined })

export const academyGroup = (id: string) => 'academy:' + id

export class AcademyStore {
  readonly #db: DatabaseSync
  readonly #billing: Billing
  readonly #accountability?: AccountabilityStore
  constructor(db: DatabaseSync, billing: Billing, accountability?: AccountabilityStore) {
    this.#db = db
    this.#billing = billing
    this.#accountability = accountability
  }

  #atomic<T>(work: () => T) {
    if (this.#db.isTransaction) return work()
    this.#db.exec('BEGIN IMMEDIATE')
    try { const data = work(); this.#db.exec('COMMIT'); return data }
    catch (error) { this.#db.exec('ROLLBACK'); throw error }
  }

  event(owner: string, kind: AcademyEventKind, reference: string, agent?: AgentAddress, detail?: string) {
    this.#db.prepare('INSERT INTO academy_events(owner_id,at,kind,agent,version,reference,detail) VALUES (?,?,?,?,?,?,?)')
      .run(owner, Date.now(), kind, agent?.id ?? null, agent?.version ?? null, reference, detail ?? null)
  }

  programs(owner: string) {
    return (this.#db.prepare(`SELECT ${programColumns} FROM academy_programs WHERE owner_id=? ORDER BY created DESC,rowid DESC LIMIT 80`)
      .all(owner) as ProgramRow[]).map(asProgram)
  }

  program(owner: string, id: string) {
    const row = this.#db.prepare(`SELECT ${programColumns} FROM academy_programs WHERE owner_id=? AND id=?`).get(owner,id) as ProgramRow | undefined
    if (!row) throw new CoreError('not_found')
    return asProgram(row)
  }

  activeProgram(owner: string, agent: string, version: string) {
    const row = this.#db.prepare(`SELECT ${programColumns} FROM academy_programs WHERE owner_id=? AND agent=? AND agent_version=? AND state='approved'`)
      .get(owner,agent,version) as ProgramRow|undefined
    return row && asProgram(row)
  }

  createProgram(owner: string, id: string, agent: AgentAddress, data: ProgramData, suggestion?: {id: string; material: MaterialInput}) {
    this.#atomic(() => {
      const row = this.#db.prepare('SELECT coalesce(max(version),0)+1 AS next FROM academy_programs WHERE owner_id=? AND agent=?').get(owner,agent.id)
      this.#db.prepare("INSERT INTO academy_programs VALUES (?,?,?,?,?,'draft',?,?)")
        .run(owner,id,agent.id,agent.version,Number(row?.next),Date.now(),JSON.stringify(data))
      this.event(owner,'program',id,agent)
      if (suggestion) this.#insertMaterial(owner,suggestion.id,1,suggestion.material,id)
    })
  }

  addLearningProgram(owner: string,id: string,agent: AgentAddress,data: ProgramData,
    materials: {id:string;data:MaterialInput & Pick<StudyMaterial,'lesson'>;origin:string}[],link: ()=>void) {
    this.#atomic(()=>{
      for(const item of materials)this.#insertMaterial(owner,item.id,1,item.data,item.origin)
      this.createProgram(owner,id,agent,data)
      link()
    })
  }

  approve(owner: string, program: AcademyProgram) {
    this.#atomic(() => {
      if (this.active(owner)) throw new CoreError('busy')
      this.#db.prepare("UPDATE academy_programs SET state='superseded' WHERE owner_id=? AND agent=? AND state='approved'").run(owner,program.agent.id)
      const changed = this.#db.prepare("UPDATE academy_programs SET state='approved' WHERE owner_id=? AND id=? AND state='draft'").run(owner,program.id)
      if (!changed.changes) throw new CoreError('conflict')
      this.#revoke(owner,program.agent.id,'revoked')
      this.setAgent(owner,program.agent,'preparation')
      this.event(owner,'approved',program.id,program.agent)
    })
  }

  setAgent(owner: string, agent: AgentAddress, state: 'preparation'|'evaluation'|'admitted'|'isolated') {
    this.#db.prepare("UPDATE factory_agents SET state=? WHERE owner_id=? AND id=? AND version=? AND builtin IS NULL AND state NOT IN ('paused','isolated','retired')")
      .run(state,owner,agent.id,agent.version)
  }

  isolateIncident(owner: string, agent: AgentAddress, reference: string, reason: string) {
    this.#atomic(()=>{
      this.#revoke(owner,agent.id,'revoked')
      this.setAgent(owner,agent,'isolated')
      this.event(owner,'incident',reference,agent,reason)
      this.#accountability?.critical(owner,agent.id,agent.version,reference,Date.now())
    })
  }

  retrain(owner: string, agent: AgentAddress) {
    this.#db.prepare("UPDATE factory_agents SET state='preparation' WHERE owner_id=? AND id=? AND version=? AND builtin IS NULL AND state!='retired'")
      .run(owner,agent.id,agent.version)
  }

  materials(owner: string) {
    return (this.#db.prepare(`SELECT ${materialColumns} FROM academy_materials WHERE owner_id=? ORDER BY created DESC,rowid DESC LIMIT 100`)
      .all(owner) as MaterialRow[]).map(asMaterial)
  }

  material(owner: string, ref: MaterialRef) {
    const row = this.#db.prepare(`SELECT ${materialColumns} FROM academy_materials WHERE owner_id=? AND id=? AND version=?`)
      .get(owner,ref.id,ref.version) as MaterialRow | undefined
    if (!row) throw new CoreError('not_found')
    return asMaterial(row)
  }

  addMaterial(owner: string, id: string, data: MaterialInput, origin: string, previous?: number) {
    this.#atomic(() => {
      const current = this.#db.prepare('SELECT max(version) AS version FROM academy_materials WHERE owner_id=? AND id=?').get(owner,id)?.version ?? undefined
      if (current !== previous) throw new CoreError('conflict')
      this.#insertMaterial(owner,id,(previous ?? 0)+1,data,origin)
    })
  }

  #insertMaterial(owner: string, id: string, version: number, data: MaterialInput, origin: string) {
    this.#db.prepare("INSERT INTO academy_materials VALUES (?,?,?,'proposed',?,?,NULL,?)")
      .run(owner,id,version,origin,Date.now(),JSON.stringify(data))
    this.event(owner,'material',id)
  }

  decideMaterial(owner: string, ref: MaterialRef, approve: boolean) {
    this.#atomic(() => {
      const prior = this.material(owner,ref)
      if (approve ? prior.status !== 'proposed' : prior.status === 'revoked') throw new CoreError('conflict')
      this.#db.prepare('UPDATE academy_materials SET status=?,checked=? WHERE owner_id=? AND id=? AND version=?')
        .run(approve ? 'verified' : 'revoked',Date.now(),owner,ref.id,ref.version)
      this.event(owner,approve ? 'verified' : 'revoked',ref.id)
      if (!approve) {
        const affected = this.#db.prepare("SELECT id,agent FROM academy_programs WHERE owner_id=? AND state='approved'").all(owner)
        for (const row of affected) {
          if (this.program(owner,String(row.id)).materialRefs.some((item) => item.id === ref.id && item.version === ref.version)) {
            this.#revoke(owner,String(row.agent),'revoked')
          }
        }
      }
    })
  }

  corpora(owner: string): AcademyCorpus[] {
    return this.#db.prepare(`SELECT id,program,version,json_array_length(cases) AS cases,created AS createdAt FROM academy_corpora
      WHERE owner_id=? ORDER BY rowid DESC LIMIT 80`).all(owner) as Omit<AcademyCorpus,'technical'>[]
  }

  corpus(owner: string, program: string, id: string) {
    const row = this.#db.prepare('SELECT cases FROM academy_corpora WHERE owner_id=? AND program=? AND id=?').get(owner,program,id)
    if (!row) throw new CoreError('not_found')
    return JSON.parse(String(row.cases)) as AcademyCase[]
  }

  addCorpus(owner: string, program: AcademyProgram, id: string, cases: AcademyCase[], draft?: { id: string; technical: boolean }) {
    this.#atomic(() => {
      const row = this.#db.prepare('SELECT coalesce(max(version),0)+1 AS next FROM academy_corpora WHERE owner_id=? AND program=?').get(owner,program.id)
      this.#db.prepare('INSERT INTO academy_corpora VALUES (?,?,?,?,?,?)').run(owner,id,program.id,Number(row?.next),Date.now(),JSON.stringify(cases))
      if (draft) {
        if (this.#db.prepare("SELECT 1 FROM academy_events WHERE owner_id=? AND kind='corpus' AND reference=? AND detail='draft_approved'").get(owner,draft.id))
          throw new CoreError('conflict')
        this.event(owner,'corpus',draft.id,program.agent,'draft_approved')
      }
      this.event(owner,'corpus',id,program.agent,draft?.technical ? 'technical_frozen' : 'corpus_frozen')
    })
  }

  technicalCorpus(owner: string, id: string) {
    return Boolean(this.#db.prepare("SELECT 1 FROM academy_events WHERE owner_id=? AND kind='corpus' AND reference=? AND detail='technical_frozen'").get(owner,id))
  }

  hasHold(owner: string, program: string) {
    const group = this.program(owner,program).budgetGroup ?? program
    return Boolean(this.#db.prepare(`SELECT 1 ${costJoin} WHERE r.owner_id=?
      AND r.program IN (SELECT id FROM academy_programs WHERE owner_id=? AND (id=? OR json_extract(data,'$.budgetGroup')=?))
      AND c.state IN ('reserved','unconfirmed') LIMIT 1`).get(owner,owner,group,group))
  }

  checkpoint(owner: string, run: string, result: AcademyResult) {
    this.#db.prepare("UPDATE academy_runs SET result=? WHERE owner_id=? AND id=? AND state='running'")
      .run(JSON.stringify(result), owner, run)
  }

  active(owner: string) {
    return Boolean(this.#db.prepare("SELECT 1 FROM academy_runs WHERE owner_id=? AND state='running'").get(owner))
  }
  start(owner: string, job: RunRecord) {
    this.#atomic(() => {
      if (this.active(owner)) throw new CoreError('busy')
      if (this.#db.prepare('SELECT 1 FROM academy_runs WHERE owner_id=? AND id=?').get(owner,job.id)) throw new CoreError('conflict')
      this.#db.prepare("INSERT INTO academy_runs VALUES (?,?,?,?,?,?,?,'running',?,?,?,?,NULL,NULL)")
        .run(owner,job.id,job.program,job.agent.id,job.agent.version,job.model,job.phase,Date.now(),job.corpus ?? null,job.exercise ?? null,job.budgetCents)
      if (job.model !== MOCK_MODEL && (job.phase === 'exam' || job.phase === 'reassessment')) {
        this.#revoke(owner,job.agent.id,'revoked')
        this.setAgent(owner,job.agent,'evaluation')
      }
      this.event(owner,job.phase,job.id,job.agent)
    })
  }

  run(owner: string,id: string) {
    const row = this.#db.prepare(`SELECT ${runFields} ${costJoin} WHERE r.owner_id=? AND r.id=? GROUP BY r.id`).get(owner,id) as RunRow | undefined
    if (!row) throw new CoreError('not_found')
    return asRun(row)
  }

  runs(owner: string) {
    return (this.#db.prepare(`SELECT ${runFields} ${costJoin} WHERE r.owner_id=? GROUP BY r.id ORDER BY r.started DESC,r.rowid DESC LIMIT 80`)
      .all(owner) as RunRow[]).map(asRun)
  }

  #phaseCost(owner: string, phase: AcademyPhase) {
    return this.#db.prepare(`SELECT ${charges} ${costJoin} WHERE r.owner_id=? AND o.phase=?`).get(owner,phase) as AgentCost
  }

  totals(owner: string) {
    const phases: AcademyPhase[] = ['program','study','practice','exam','review','reassessment','production','training','corpus']
    return Object.fromEntries(phases.map((phase) => [phase,this.#phaseCost(owner,phase)])) as Record<AcademyPhase,AgentCost>
  }

  checkBudget(owner: string, job: RunRecord, amount: number) {
    const current = this.run(owner,job.id)
    if (current.state !== 'running') throw new CoreError('forbidden')
    if (current.cost.held) throw new AcademyError('budget_limit','pending_charge')
    if (amount + current.cost.spent + current.cost.held > job.budgetCents*NANOS_PER_CENT) throw new CoreError('budget_limit')
    if (job.phase !== 'production') {
      const program = this.program(owner,job.program)
      const group = program.budgetGroup ?? program.id
      const limit = program.budgetCents*NANOS_PER_CENT
      const cost = this.#db.prepare(`SELECT ${charges} ${costJoin} WHERE r.owner_id=? AND r.phase!='production'
        AND r.program IN (SELECT id FROM academy_programs WHERE owner_id=? AND (id=? OR json_extract(data,'$.budgetGroup')=?))`)
        .get(owner,owner,group,group) as AgentCost
      if (amount + cost.held + cost.spent > limit) throw new CoreError('budget_limit')
    }
    this.#billing.check(owner,amount,Date.now(),academyGroup(job.id))
  }

  reserve(owner: string, job: RunRecord, id: string, phase: AcademyPhase, quote: Reservation, check: () => void) {
    return this.#atomic(() => {
      check()
      if (this.#db.prepare('SELECT 1 FROM academy_operations WHERE owner_id=? AND id=?').get(owner,id)) throw new CoreError('conflict')
      this.checkBudget(owner,job,quote.maxNanos)
      const group = academyGroup(job.id)
      const charge = this.#billing.reserve(owner,group,id,{ ...quote, group })
      this.#db.prepare("INSERT INTO academy_operations VALUES (?,?,?,?,?,'running')").run(owner,id,job.id,phase,quote.model)
      return charge
    })
  }

  settle(owner: string, run: string, id: string, settlement: Settlement) {
    this.#atomic(() => {
      const row = this.#db.prepare("UPDATE academy_operations SET state='closed' WHERE owner_id=? AND run=? AND id=? AND state='running'").run(owner,run,id)
      if (row.changes) this.#billing.finish(academyGroup(run),id,settlement)
    })
  }

  finish(owner: string, job: RunRecord, state: 'completed'|'failed'|'cancelled', result?: AcademyResult, error?: ErrorCode) {
    this.#atomic(() => {
      const row = this.#db.prepare("UPDATE academy_runs SET state=?,result=coalesce(?,result),error=? WHERE owner_id=? AND id=? AND state='running'")
        .run(state,result ? JSON.stringify(result) : null,error ?? null,owner,job.id)
      if (!row.changes) return
      if (result?.critical && job.model !== MOCK_MODEL) {
        this.#revoke(owner,job.agent.id,'revoked')
        this.setAgent(owner,job.agent,'isolated')
        this.event(owner,'incident',job.id,job.agent,'critical_result')
        this.#accountability?.critical(owner,job.agent.id,job.agent.version,job.id,Date.now())
      } else if (job.model !== MOCK_MODEL && (job.phase === 'exam' || job.phase === 'reassessment')) {
        this.setAgent(owner,job.agent,result?.passed && state === 'completed' ? 'evaluation' : 'preparation')
        this.event(owner,result?.passed && state === 'completed' ? 'awaiting_owner' : 'retraining',job.id,job.agent)
      }
      this.event(owner,state,job.id,job.agent)
    })
  }

  progress(owner: string, program: string): AcademyProgress[] {
    const rows = this.#db.prepare(`SELECT phase,exercise,result,model,state FROM academy_runs WHERE owner_id=? AND program=?
      AND (phase='training' OR state='completed' AND phase IN ('study','practice')) AND result IS NOT NULL`).iterate(owner,program)
    const byModel = new Map<string, { study: boolean; exercises: Set<number> }>()
    for (const row of rows) {
      const model = String(row.model)
      const current = byModel.get(model) ?? { study: false, exercises: new Set<number>() }
      const result = JSON.parse(String(row.result)) as AcademyResult
      const steps = row.phase === 'training' ? (result.steps ?? []).filter((step)=>!step.critical) : [
        { exercise: row.phase === 'study' ? undefined : Number(row.exercise), passed: result.passed === true, technical: model === MOCK_MODEL && Boolean(result.answer) },
      ]
      for (const step of steps) {
        if (model === MOCK_MODEL ? !step.technical || result.critical && row.phase!=='training' : !step.passed) continue
        if (step.exercise === undefined) current.study = true
        else current.exercises.add(step.exercise)
      }
      byModel.set(model,current)
    }
    return [...byModel].map(([model,progress])=>({ model,study:progress.study,exercises:[...progress.exercises] }))
  }

  ready(owner: string, program: string, model?: string) {
    return Boolean(this.#db.prepare(`SELECT 1 FROM academy_events WHERE owner_id=? AND reference=? AND kind=?
      AND (detail IS NULL OR detail=? OR ? IS NULL)`).get(owner,program,model === MOCK_MODEL ? 'technical_ready' : 'ready',model ?? null,model ?? null))
  }

  grants(owner: string) {
    return (this.#db.prepare(`SELECT ${grantColumns} FROM academy_grants WHERE owner_id=? ORDER BY issued DESC LIMIT 80`)
      .all(owner) as GrantRow[]).map(asGrant)
  }

  activeGrant(owner: string, agent: string) {
    const row = this.#db.prepare(`SELECT ${grantColumns} FROM academy_grants WHERE owner_id=? AND agent=? AND state='active'`).get(owner,agent) as GrantRow | undefined
    return row && asGrant(row)
  }

  corpusUsed(owner: string, id: string) {
    return Boolean(this.#db.prepare('SELECT 1 FROM academy_runs WHERE owner_id=? AND corpus=? LIMIT 1').get(owner,id))
  }

  grant(owner: string, data: Omit<AcademyGrant,'state'>) {
    this.#atomic(() => {
      const latest = this.#db.prepare("SELECT id FROM academy_runs WHERE owner_id=? AND agent=? AND model!='mock' AND phase IN ('exam','reassessment') ORDER BY rowid DESC LIMIT 1")
        .get(owner,data.agent.id)?.id
      const exam = this.run(owner,data.exam)
      if (latest !== data.exam || exam.state !== 'completed' || exam.result?.passed !== true || this.active(owner)) throw new CoreError('forbidden')
      if (this.#db.prepare('SELECT 1 FROM academy_grants WHERE owner_id=? AND exam=?').get(owner,data.exam)) throw new CoreError('conflict')
      this.#revoke(owner,data.agent.id,'revoked')
      this.#db.prepare("INSERT INTO academy_grants VALUES (?,?,?,?,?,?,?,?,?,?,?,'active')")
        .run(owner,data.id,data.agent.id,data.agent.version,data.exam,data.program,data.model,data.issuedAt,data.expiresAt,data.budgetCents, Number(data.cloud))
      this.setAgent(owner,data.agent,'admitted')
      this.event(owner,'admitted',data.id,data.agent)
    })
  }

  #revoke(owner: string, agent: string, state: 'expired'|'revoked') {
    const current = this.activeGrant(owner,agent)
    if (!current) return
    this.#db.prepare('UPDATE academy_grants SET state=? WHERE owner_id=? AND id=?').run(state,owner,current.id)
    const row = this.#db.prepare("SELECT version FROM factory_agents WHERE owner_id=? AND id=? AND state='admitted'").get(owner,agent)
    if (row) this.setAgent(owner,{ id: agent, version: String(row.version) },'preparation')
    this.event(owner,state,current.id,current.agent)
  }

  revoke(owner: string, agent: string, detail?: string) {
    this.#atomic(() => {
      this.#revoke(owner,agent,'revoked')
      if (detail) this.event(owner,'retraining',agent,undefined,detail)
    })
  }

  expire(owner: string, now: number) {
    const expired = this.#db.prepare("SELECT agent FROM academy_grants WHERE owner_id=? AND state='active' AND expires<=?").all(owner,now)
    if (expired.length) this.#atomic(() => expired.forEach((row) => this.#revoke(owner,String(row.agent),'expired')))
  }

  events(owner: string) {
    return this.#db.prepare('SELECT at,kind,agent,version,reference,detail FROM academy_events WHERE owner_id=? ORDER BY sequence DESC LIMIT 100')
      .all(owner) as AcademyEvent[]
  }
}

export function interruptAcademy(db: DatabaseSync) {
  db.prepare(`INSERT INTO academy_events(owner_id,at,kind,agent,version,reference)
    SELECT owner_id,?,'interrupted',agent,agent_version,id FROM academy_runs WHERE state='running'`).run(Date.now())
  db.exec(`UPDATE factory_agents SET state='preparation' WHERE builtin IS NULL AND state='evaluation' AND EXISTS
    (SELECT 1 FROM academy_runs r WHERE r.owner_id=factory_agents.owner_id AND r.agent=factory_agents.id AND r.state='running'
    AND r.model!='mock' AND r.phase IN ('exam','reassessment'));
    UPDATE academy_runs SET state='interrupted' WHERE state='running';
    UPDATE academy_operations SET state='interrupted' WHERE state='running';`)
}

export function suspendRestoredAcademy(db: DatabaseSync) {
  interruptAcademy(db)
  db.prepare(`INSERT INTO academy_events(owner_id,at,kind,agent,version,reference)
    SELECT owner_id,?,'restored',agent,agent_version,id FROM academy_grants WHERE state='active'`).run(Date.now())
  db.exec("UPDATE academy_grants SET state='revoked' WHERE state='active'")
}
