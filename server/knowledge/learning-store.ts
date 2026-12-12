import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { learningRunLimit,type EditionCheck,type LearningCheckpoint,type LearningDiagnostic,type LearningDraft,type LearningEstimate,type LearningModule,
  type LearningPlan,type LearningProgress,type LearningReuse,type LearningRun } from '../../shared/learning.ts'
import type { ErrorCode } from '../../shared/protocol.ts'
import type { Billing,Reservation,Settlement } from '../billing.ts'
import { CoreError } from '../errors.ts'

export const learningMigration = `
  CREATE TABLE research_learning (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, document_id TEXT NOT NULL REFERENCES research_documents(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','working','paused','completed','failed')),
    created INTEGER NOT NULL, updated INTEGER NOT NULL, plan TEXT NOT NULL, modules TEXT NOT NULL, edition TEXT
  );
  CREATE INDEX research_learning_owner ON research_learning(owner_id,document_id,created);
  CREATE TABLE research_learning_transfers (
    owner_id TEXT NOT NULL, study_id TEXT NOT NULL REFERENCES research_learning(id) ON DELETE CASCADE,
    previous TEXT NOT NULL, program TEXT NOT NULL, request TEXT NOT NULL, PRIMARY KEY(owner_id,study_id,previous)
  );
`
type StoredPlan = LearningPlan & Pick<LearningRun,'approved'|'failure'|'diagnostic'|'progress'|'reuse'>
type Row = Omit<LearningRun,'plan'|'modules'|'edition'|'cost'|'mode'|'approved'|'failure'|'diagnostic'|'progress'|'reuse'> & { plan:string; modules:string; edition:string|null }
const fields = 'id,document_id AS document,fingerprint,state,created,updated,plan,modules,edition'

export class LearningStore {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) { this.#db=db }

  start(owner: string,document: string,fingerprint: string,plan: LearningPlan,approved?: LearningEstimate,reuse?:LearningReuse,edition?:EditionCheck) {
    const current=this.#db.prepare('SELECT count(*) AS count FROM research_learning WHERE owner_id=? AND document_id=?').get(owner,document)
    if(Number(current?.count)>=learningRunLimit)throw new CoreError('body_limit')
    const id=randomUUID(),now=Date.now()
    this.#db.prepare("INSERT INTO research_learning VALUES (?,?,?,?,'queued',?,?,?,'[]',?)")
      .run(id,owner,document,fingerprint,now,now,JSON.stringify({...plan,approved,reuse}),edition ? JSON.stringify(edition) : null)
    return this.get(owner,id)
  }

  get(owner: string,id: string): LearningRun {
    const row=this.#db.prepare(`SELECT ${fields} FROM research_learning WHERE owner_id=? AND id=?`).get(owner,id) as Row|undefined
    if(!row)throw new CoreError('not_found')
    const {approved,failure,diagnostic,progress,reuse,...plan}=JSON.parse(row.plan) as StoredPlan
    return { ...row,plan,approved,failure,diagnostic,progress,reuse,modules:JSON.parse(row.modules),edition:row.edition ? JSON.parse(row.edition) : undefined,
      mode:approved ? 'professional' as const : 'local_text_review' as const,cost:approved ? this.cost(owner,id) : {spent:0,held:0} }
  }

  private cost(owner: string,id: string) {
    return this.#db.prepare(`SELECT coalesce(sum(cost_nanos),0) AS spent,
      coalesce(sum(CASE WHEN state IN ('reserved','unconfirmed') THEN reserved_nanos ELSE 0 END),0) AS held
      FROM model_charges WHERE owner_id=? AND group_id=?`).get(owner,id) as LearningRun['cost']
  }

  reserve(billing: Billing,owner: string,id: string,operation: string,charge: Reservation,check: ()=>void) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      check()
      const run=this.get(owner,id)
      if(run.state!=='working' || !run.approved || run.cost.held)throw new CoreError('conflict')
      const available=run.approved.maximumNanos-run.cost.spent
      if(charge.maxNanos>available)throw new CoreError('budget_limit',{
        scope:'request',stage:'text',requiredNanos:charge.maxNanos,availableNanos:Math.max(0,available),
      })
      const key=billing.reserve(owner,id,operation,{...charge,group:id})
      this.#db.exec('COMMIT')
      return key
    } catch(error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  settle(billing: Billing,owner: string,id: string,operation: string,settlement: Settlement,diagnostic?: LearningDiagnostic,commit?:()=>void) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      billing.finish(id,operation,settlement)
      if(diagnostic)this.#db.prepare("UPDATE research_learning SET plan=json_set(plan,'$.diagnostic',json(?)) WHERE owner_id=? AND id=?")
        .run(JSON.stringify(diagnostic),owner,id)
      if(typeof settlement==='object')commit?.()
      this.#db.exec('COMMIT')
    } catch(error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  list(owner: string,document: string) {
    return this.#db.prepare('SELECT id,state,updated AS at,json_array_length(modules) AS done FROM research_learning WHERE owner_id=? AND document_id=? ORDER BY updated DESC,rowid DESC')
      .all(owner,document) as {id:string;state:LearningRun['state'];at:number;done:number}[]
  }

  approvedRun(owner: string,document: string,quote: string) {
    const row=this.#db.prepare("SELECT id FROM research_learning WHERE owner_id=? AND document_id=? AND json_extract(plan,'$.approved.quote')=?")
      .get(owner,document,quote)
    return typeof row?.id==='string' ? this.get(owner,row.id) : undefined
  }

  claim(owner: string,id: string) {
    if(!this.#db.prepare("UPDATE research_learning SET state='working',updated=? WHERE owner_id=? AND id=? AND state IN ('queued','paused')")
      .run(Date.now(),owner,id).changes)throw new CoreError('conflict')
  }

  checkpoint(owner: string,run: LearningRun,module: LearningModule) {
    const modules=[...run.modules,module]
    const state=modules.length===run.plan.objectives.length ? 'completed' : 'working'
    const changed=this.#db.prepare(`UPDATE research_learning SET modules=?,state=?,updated=?,
      plan=CASE WHEN json_type(plan,'$.progress')='object' THEN json_remove(json_set(plan,'$.progress.batches',json('[]')),'$.progress.drafts') ELSE plan END WHERE owner_id=? AND id=?
      AND state='working' AND json_array_length(modules)=?`).run(JSON.stringify(modules),state,Date.now(),owner,run.id,run.modules.length)
    if(!changed.changes)throw new CoreError('conflict')
  }

  private saveProgress(owner: string,id: string,progress: LearningProgress) {
    if(!this.#db.prepare("UPDATE research_learning SET plan=json_set(plan,'$.progress',json(?)),updated=? WHERE owner_id=? AND id=? AND state='working'")
      .run(JSON.stringify(progress),Date.now(),owner,id).changes)throw new CoreError('conflict')
  }

  saveQuestions(owner: string,id: string,questions: string[][]) {
    this.saveProgress(owner,id,{questions,batches:[]})
  }

  saveReviewedBatch(owner:string,id:string,batch:LearningCheckpoint) {
    const run=this.get(owner,id)
    if(batch.module!==run.modules.length+1)throw new CoreError('conflict')
    const earlier=run.progress?.batches?.filter((item)=>item.batch!==batch.batch) ?? []
    this.saveProgress(owner,id,{questions:run.progress?.questions,batches:[...earlier,batch],
      drafts:run.progress?.drafts?.filter(({batch:number})=>number!==batch.batch)})
  }

  saveDraft(owner:string,id:string,draft:LearningDraft) {
    const run=this.get(owner,id)
    if(draft.module!==run.modules.length+1)throw new CoreError('conflict')
    const earlier=run.progress?.drafts?.filter(({batch})=>batch!==draft.batch) ?? []
    this.saveProgress(owner,id,{questions:run.progress?.questions,batches:run.progress?.batches ?? [],drafts:[...earlier,draft]})
  }

  pause(owner: string,id: string,failed=false) {
    this.#db.prepare("UPDATE research_learning SET state=?,updated=? WHERE owner_id=? AND id=? AND state='working'")
      .run(failed ? 'failed' : 'paused',Date.now(),owner,id)
  }

  fail(owner: string,id: string,code: ErrorCode) {
    this.#db.prepare("UPDATE research_learning SET state='failed',plan=json_set(plan,'$.failure',?),updated=? WHERE owner_id=? AND id=? AND state='working'")
      .run(code,Date.now(),owner,id)
  }

  recover() {
    this.#db.prepare("UPDATE research_learning SET state='paused',updated=? WHERE state IN ('working','queued')").run(Date.now())
  }

  attest(owner: string,id: string,edition: EditionCheck) {
    if(!this.#db.prepare("UPDATE research_learning SET edition=?,updated=? WHERE owner_id=? AND id=? AND state='completed'")
      .run(JSON.stringify(edition),Date.now(),owner,id).changes)throw new CoreError('conflict')
  }

  transferred(owner: string,id: string,previous: string) {
    return this.#db.prepare('SELECT program,request FROM research_learning_transfers WHERE owner_id=? AND study_id=? AND previous=?')
      .get(owner,id,previous) as {program:string;request:string}|undefined
  }

  recordTransfer(owner: string,id: string,previous: string,program: string,request: string) {
    this.#db.prepare('INSERT INTO research_learning_transfers VALUES (?,?,?,?,?)').run(owner,id,previous,program,request)
  }
}
