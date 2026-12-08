import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { learningRunLimit,type EditionCheck,type LearningModule,type LearningPlan,type LearningRun } from '../../shared/learning.ts'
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
type Row = Omit<LearningRun,'plan'|'modules'|'edition'|'cost'|'mode'> & { plan:string; modules:string; edition:string|null }
const fields = 'id,document_id AS document,fingerprint,state,created,updated,plan,modules,edition'
function unpack(row: Row): LearningRun {
  return { ...row,plan:JSON.parse(row.plan),modules:JSON.parse(row.modules),edition:row.edition ? JSON.parse(row.edition) : undefined,
    mode:'local_text_review',cost:{spent:0,held:0} }
}

export class LearningStore {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) { this.#db=db }

  start(owner: string,document: string,fingerprint: string,plan: LearningPlan) {
    const current=this.#db.prepare('SELECT count(*) AS count FROM research_learning WHERE owner_id=? AND document_id=?').get(owner,document)
    if(Number(current?.count)>=learningRunLimit)throw new CoreError('body_limit')
    const id=randomUUID(),now=Date.now()
    this.#db.prepare("INSERT INTO research_learning VALUES (?,?,?,?,'queued',?,?,?,'[]',NULL)")
      .run(id,owner,document,fingerprint,now,now,JSON.stringify(plan))
    return this.get(owner,id)
  }

  get(owner: string,id: string) {
    const row=this.#db.prepare(`SELECT ${fields} FROM research_learning WHERE owner_id=? AND id=?`).get(owner,id) as Row|undefined
    if(!row)throw new CoreError('not_found')
    return unpack(row)
  }

  list(owner: string,document: string) {
    return this.#db.prepare('SELECT id,state,updated AS at,json_array_length(modules) AS done FROM research_learning WHERE owner_id=? AND document_id=? ORDER BY updated DESC,rowid DESC')
      .all(owner,document) as {id:string;state:LearningRun['state'];at:number;done:number}[]
  }

  claim(owner: string,id: string) {
    if(!this.#db.prepare("UPDATE research_learning SET state='working',updated=? WHERE owner_id=? AND id=? AND state IN ('queued','paused')")
      .run(Date.now(),owner,id).changes)throw new CoreError('conflict')
  }

  checkpoint(owner: string,run: LearningRun,module: LearningModule) {
    const modules=[...run.modules,module]
    const state=modules.length===run.plan.objectives.length ? 'completed' : 'working'
    const changed=this.#db.prepare(`UPDATE research_learning SET modules=?,state=?,updated=? WHERE owner_id=? AND id=?
      AND state='working' AND json_array_length(modules)=?`).run(JSON.stringify(modules),state,Date.now(),owner,run.id,run.modules.length)
    if(!changed.changes)throw new CoreError('conflict')
  }

  pause(owner: string,id: string,failed=false) {
    this.#db.prepare("UPDATE research_learning SET state=?,updated=? WHERE owner_id=? AND id=? AND state='working'")
      .run(failed ? 'failed' : 'paused',Date.now(),owner,id)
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
