import { learningScope,sameLearningScope,type LearningScope } from '../../shared/learning.ts'
import { LearningStore } from './learning-store.ts'
import { bilingualQuery,isLocatorHeading } from './meaning.ts'
import { studyDocument } from './study.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DocumentInfo, DocumentView, MaterialDraft, Passage, ReadFailure } from '../../shared/knowledge.ts'
import { researchTokens } from '../../shared/research-plan.ts'
import { CoreError } from '../errors.ts'
import type { IndexedDocument } from './extract.ts'

export const knowledgeMigration = `
  CREATE TABLE research_documents (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, task_id TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE,
    info TEXT NOT NULL, draft TEXT NOT NULL, bytes INTEGER NOT NULL);
  CREATE INDEX research_document_owner ON research_documents(owner_id, task_id);
  CREATE TABLE research_passages (id INTEGER PRIMARY KEY, document_id TEXT NOT NULL REFERENCES research_documents(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, heading TEXT, page INTEGER, anchor TEXT, text TEXT NOT NULL, links TEXT NOT NULL, UNIQUE(document_id, number));
  CREATE VIRTUAL TABLE research_fts USING fts5(heading, text, content='research_passages', content_rowid='id', tokenize='unicode61');
  INSERT INTO research_fts(research_fts, rank) VALUES('secure-delete', 1);
  CREATE TRIGGER research_passage_add AFTER INSERT ON research_passages BEGIN
    INSERT INTO research_fts(rowid, heading, text) VALUES (new.id, new.heading, new.text);
  END;
  CREATE TRIGGER research_passage_delete AFTER DELETE ON research_passages BEGIN
    INSERT INTO research_fts(research_fts, rowid, heading, text) VALUES('delete', old.id, old.heading, old.text);
  END;
  CREATE TABLE research_failures (id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE, data TEXT NOT NULL);
  CREATE INDEX research_failure_task ON research_failures(task_id);
`

const unpack = <T>(value: unknown) => JSON.parse(String(value)) as T
const passagesFields = 'p.number, p.heading, p.page, p.anchor, p.text, p.links'
type PassageRow = Omit<Passage,'links' | 'heading' | 'anchor' | 'page' | 'scopes'> & { links: string; heading: string | null; anchor: string | null; page: number | null }

function tokens(query: string) {
  const original=researchTokens(query).filter((term)=>term.length>=3 || /^\d+$/u.test(term))
  const normalized = original.slice(0,24).flatMap((term)=>['"'+term+'"', ...(term.length >= 7 && /^\p{L}+$/u.test(term) ? ['"'+term.slice(0,-2)+'"*'] : [])])
  normalized.push(...bilingualQuery(query).map((term)=>'"'+term+'"'+(term.length>=5 && /^\p{L}+$/u.test(term) ? '*' : '')))
  return [...new Set(normalized)].join(' OR ')
}

const passage = ({ links, heading, anchor, page, ...row }: PassageRow): Passage =>
  ({ ...row, heading:heading ?? undefined, anchor:anchor ?? undefined, page:page ?? undefined, links:unpack(links) })

export class KnowledgeStore {
  readonly #db: DatabaseSync
  readonly learning: LearningStore
  constructor(db: DatabaseSync) { this.#db=db; this.learning=new LearningStore(db) }

  save(owner: string, input: IndexedDocument, query: string, task?: string) {
    if (task && !this.#db.prepare("SELECT 1 FROM agent_tasks WHERE id=? AND owner_id=? AND state='running'").get(task,owner))
      throw new CoreError('not_found')
    const id = randomUUID()
    const doc: DocumentInfo = { id,task,...input.info }
    const bytes = input.passages.reduce((sum,part)=>sum+Buffer.byteLength(JSON.stringify(part)),0)
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const held = this.#db.prepare('SELECT COALESCE(sum(bytes),0) AS n FROM research_documents WHERE owner_id=?').get(owner)
      if (Number(held?.n) + bytes > 48 * 1024 * 1024) throw new CoreError('body_limit')
      const prior = doc.url && this.#db.prepare("SELECT info FROM research_documents WHERE owner_id=? AND json_extract(info,'$.url')=? ORDER BY rowid DESC LIMIT 1")
        .get(owner,doc.url)
      if (prior) {
        const previous = unpack<DocumentInfo>(prior.info)
        doc.revisionCheck = { state:doc.fingerprint===previous.fingerprint ? 'same' : doc.revised && previous.revised && doc.revised!==previous.revised ? 'dated_change' : 'changed',
          comparedAt:previous.readAt }
      }
      this.#db.prepare('INSERT INTO research_documents VALUES(?,?,?,?,?,?)').run(id,owner,task ?? null,JSON.stringify(doc),'{}',bytes)
      const add = this.#db.prepare('INSERT INTO research_passages(document_id,number,heading,page,anchor,text,links) VALUES(?,?,?,?,?,?,?)')
      for (const part of input.passages) add.run(id,part.number,part.heading ?? null,part.page ?? null,part.anchor ?? null,part.text,JSON.stringify(part.links))
      const matched = this.#passages(id,query,0,3)
      const parts = (matched.length ? matched : this.#passages(id,'',0,3)).sort((a,b)=>a.number-b.number)
      const draft=studyDocument(doc,this.#scan(id,doc.sections),query)
      this.#db.prepare('UPDATE research_documents SET draft=? WHERE id=?').run(JSON.stringify(draft),id)
      this.#db.exec('COMMIT')
      return { document:doc,draft,passages:parts }
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  info(owner: string,id: string) {
    const row=this.#db.prepare('SELECT info FROM research_documents WHERE owner_id=? AND id=?').get(owner,id)
    if(!row)throw new CoreError('not_found')
    return unpack<DocumentInfo>(row.info)
  }

  *sections(owner: string,id: string) { yield* this.#outline(id,this.info(owner,id).sections) }

  selection(owner: string,id: string,query: string,count: number) {
    this.info(owner,id)
    return this.#passages(id,query,0,count)
  }

  byNumber(owner: string,id: string,number: number) {
    this.info(owner,id)
    const row=this.#db.prepare(`SELECT ${passagesFields} FROM research_passages p WHERE p.document_id=? AND p.number=?`)
      .get(id,number) as PassageRow|undefined
    return row && passage(row)
  }

  *#scan(id: string,count: number) {
    for(let offset=0;offset<count;offset+=24)yield this.#passages(id,'',offset,24)
  }

  *#outline(id: string,count: number) {
    const level={section:0,chapter:1,article:2}
    let scopes:LearningScope[]=[]
    let prior:string|undefined
    for(const batch of this.#scan(id,count))yield batch.map((item)=>{
      const title=item.heading
      if(title && title!==prior){
        if(/^(?:приложение|қосымша|annex|appendix)(?=$|[^\p{L}])/iu.test(title))scopes=[]
        const scope=isLocatorHeading(title) ? learningScope(title) : undefined
        if(scope)scopes=[...scopes.filter((item)=>level[item.kind]<level[scope.kind]),scope]
        prior=title
      }
      return {...item,scopes}
    })
  }

  #passages(id: string, query: string, offset: number, count: number) {
    const scope=learningScope(query)
    if(scope) {
      const total=Number(this.#db.prepare('SELECT count(*) AS count FROM research_passages WHERE document_id=?').get(id)?.count)
      const page:Passage[]=[]
      let matched=0
      for(const batch of this.#outline(id,total))for(const part of batch){
        if(part.scopes.some((candidate)=>sameLearningScope(candidate,scope)) && matched++>=offset){
          page.push(part)
          if(page.length>=count)return page
        }
      }
      if(matched)return page
    }
    const match = tokens(query)
    if (query && !match) return []
    const rows = match ? this.#db.prepare(`SELECT ${passagesFields} FROM research_fts JOIN research_passages p ON p.id=research_fts.rowid
      WHERE research_fts MATCH ? AND p.document_id=? ORDER BY bm25(research_fts,3,1),p.number LIMIT ? OFFSET ?`).all(match,id,count,offset) :
      this.#db.prepare(`SELECT ${passagesFields} FROM research_passages p WHERE p.document_id=? ORDER BY p.number LIMIT ? OFFSET ?`).all(id,count,offset)
    return (rows as PassageRow[]).map(passage)
  }

  view(owner: string, id: string, query = '', offset = 0): DocumentView {
    const row = this.#db.prepare('SELECT info,draft FROM research_documents WHERE owner_id=? AND id=?').get(owner,id)
    if (!row) throw new CoreError('not_found')
    const document = unpack<DocumentInfo>(row.info)
    const draft = unpack<MaterialDraft>(row.draft)
    const first = this.#db.prepare("SELECT id FROM academy_materials WHERE owner_id=? AND origin=? AND status <> 'revoked' ORDER BY version DESC LIMIT 1")
      .get(owner,'research:'+id)
    if (first) draft.material = String(first.id)
    const passages = this.#passages(id,query,offset,9)
    return { document,draft,passages:passages.slice(0,8),next:passages.length > 8 ? offset+8 : undefined }
  }

  list(owner: string, task?: string) {
    const rows = task ? this.#db.prepare('SELECT info FROM research_documents WHERE owner_id=? AND task_id=? ORDER BY rowid')
      .all(owner,task) : this.#db.prepare('SELECT info FROM research_documents WHERE owner_id=? ORDER BY rowid DESC LIMIT 40').all(owner)
    return rows.map(({info})=>unpack<DocumentInfo>(info))
  }

  remove(owner: string, id: string) {
    if (!this.#db.prepare(`DELETE FROM research_documents WHERE owner_id=? AND id=? AND
      (task_id IS NULL OR EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id=task_id AND t.state<>'running'))`).run(owner,id).changes)
      throw new CoreError('not_found')
  }

  failure(owner: string, task: string, diagnostic: ReadFailure) {
    this.#db.prepare(`INSERT INTO research_failures(task_id,data) SELECT id,? FROM agent_tasks
      WHERE owner_id=? AND id=? AND state='running'`).run(JSON.stringify(diagnostic),owner,task)
  }

  failures(owner: string, task: string) {
    return this.#db.prepare(`SELECT f.data FROM research_failures f JOIN agent_tasks t ON t.id=f.task_id
      WHERE t.owner_id=? AND t.id=? ORDER BY f.id`).all(owner,task).map(({data})=>unpack<ReadFailure>(data))
  }
}
