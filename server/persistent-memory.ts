import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isMemoryCategory, memoryCategories, memoryTextLimit, memoryTitleLimit, projectFieldLimit, projectFields,
  type MemoryCategory, type MemoryDraft, type MemoryEntry, type MemoryPolicy, type MemorySource, type ProjectDetails } from '../shared/persistent-memory.ts'
import { CoreError } from './errors.ts'

export const persistentMemoryMigration = `
  ALTER TABLE conversations ADD COLUMN memory_enabled INTEGER NOT NULL DEFAULT 1 CHECK (memory_enabled IN (0, 1));
  ALTER TABLE turns ADD COLUMN memory_isolated INTEGER NOT NULL DEFAULT 0 CHECK (memory_isolated IN (0, 1));
  CREATE TABLE memory_policy (
    owner_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    cloud_allowed INTEGER NOT NULL CHECK (cloud_allowed IN (0, 1))
  );
  CREATE TABLE memory_entries (
    id TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, category TEXT NOT NULL CHECK (category IN ('profile','preferences','episodes','projects','facts','plans')),
    title TEXT NOT NULL, title_key TEXT NOT NULL, text TEXT NOT NULL, project TEXT, search_text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('confirmed','archived')), cloud_allowed INTEGER NOT NULL CHECK (cloud_allowed IN (0, 1)),
    source TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX memory_confirmed_title ON memory_entries(owner_id, category, title_key) WHERE status = 'confirmed';
  CREATE INDEX memory_owner_updated ON memory_entries(owner_id, updated_at DESC, id DESC);
  CREATE VIRTUAL TABLE memory_fts USING fts5(title, search_text, content='memory_entries',
    tokenize='unicode61 remove_diacritics 0');
  INSERT INTO memory_fts(memory_fts, rank) VALUES ('secure-delete', 1);
  CREATE TRIGGER memory_add AFTER INSERT ON memory_entries BEGIN
    INSERT INTO memory_fts(rowid, title, search_text) VALUES (new.rowid, new.title, new.search_text);
  END;
  CREATE TRIGGER memory_remove AFTER DELETE ON memory_entries BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, title, search_text)
      VALUES ('delete', old.rowid, old.title, old.search_text);
  END;
  CREATE TRIGGER memory_change AFTER UPDATE ON memory_entries BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, title, search_text)
      VALUES ('delete', old.rowid, old.title, old.search_text);
    INSERT INTO memory_fts(rowid, title, search_text)
      VALUES (new.rowid, new.title, new.search_text);
  END;
`

const fields = 'm.id, m.category, m.title, m.text, m.project, m.status, m.cloud_allowed AS cloudAllowed, m.source, m.created_at AS createdAt, m.updated_at AS updatedAt, m.revision'
type Row = Omit<MemoryEntry, 'source' | 'project' | 'cloudAllowed'> & { source: string; project: string | null; cloudAllowed: number }
const maximumEntries = 1000
const pageSize = 20
const contextSize = 2400
const stopWords = new Set('что как мне для про этот это такой наши чтобы или давай есть это мне және мен оны осы үшін туралы қалай біз бұл керек айтшы бойынша жобаны жобасын жалғастыр жалғастырайық расскажи вспомни продолжи проект проекта по о не туралы'.split(' '))

const recognizableSecret = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bssh-(?:rsa|ed25519)\s+AAAA/iu,
  /\b(?:sk-(?:proj-|ant-|svcacct-)?[a-z\d_-]{16,}|gh[pousr]_[a-z\d_]{20,}|github_pat_[a-z\d_]{20,}|xox[baprs]-[a-z\d-]{12,}|AIza[a-z\d_-]{25,}|(?:AKIA|ASIA)[A-Z\d]{16}|hf_[a-z\d]{20,}|glpat-[a-z\d_-]{15,}|[0-9]{8,12}:AA[a-z\d_-]{25,})\b/iu,
  /\b(?:bearer\s+[a-z\d._~+/-]{8,}|eyJ[a-z\d_-]{8,}\.[a-z\d_-]{8,}\.[a-z\d_-]{8,})|\b\w+:\/\/[^\s/@:]+:[^\s/@]+@/iu,
  /(?:^|[^\p{L}\p{N}])(?:api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|secret|password|passphrase|парол[ьяюе]|токен\p{L}*|(?:api[ -]?ключ|ключ\s+(?:доступа|api))|құпия\s?сөз\p{L}*|кіру кілті)\s*(?:[:=]|\s+[-–—]|\s+is\s+|\s+это\s+)\s*\S/iu,
  /(?:^|[^\p{L}\p{N}])(?:пароль|password|құпия\s?сөз)\s+[^\s,.!?]{4,}\s*(?:$|[,\n.!?])/iu,
  /(?:^|[^\p{L}\p{N}])(?:мой пароль|менің құпия\s?сөзім|my password|openai_api_key|azure_speech_key|elevenlabs_api_key)\s+\S/iu,
]

export function assertNoMemorySecrets(value: string) {
  if (recognizableSecret.some((pattern) => pattern.test(value.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/gu, '')))) {
    throw new CoreError('memory_secret')
  }
}

function field(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit || Array.from(value).some((char) => char < ' ' && char !== '\n' && char !== '\t')) throw new CoreError('invalid_request')
  const clean = value.trim().normalize('NFC')
  assertNoMemorySecrets(clean)
  return clean
}

function titleKey(title: string) {
  return title.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

export function readMemoryDraft(values: Record<string, unknown>): MemoryDraft {
  const { category, status, cloudAllowed } = values
  if (!isMemoryCategory(category) || (status !== 'confirmed' && status !== 'archived') ||
    typeof cloudAllowed !== 'boolean' || (status === 'archived' && cloudAllowed)) throw new CoreError('invalid_request')
  const title = field(values.title, memoryTitleLimit)
  const text = field(values.text, memoryTextLimit)
  if (!titleKey(title)) throw new CoreError('invalid_request')
  let project: ProjectDetails | undefined
  if (category === 'projects') {
    const details = values.project
    if (!details || typeof details !== 'object' || Array.isArray(details)) throw new CoreError('invalid_request')
    project = Object.fromEntries(projectFields.map((key) => [key, field((details as Record<string, unknown>)[key], projectFieldLimit)])) as ProjectDetails
    if (!project.goal) throw new CoreError('invalid_request')
  } else if (!text || values.project !== undefined) throw new CoreError('invalid_request')
  assertNoMemorySecrets([title, text, ...Object.values(project ?? {})].join(' '))
  return { category, title, text, project, status, cloudAllowed }
}

function entry(row: Row): MemoryEntry {
  return { ...row, project: row.project ? JSON.parse(row.project) as ProjectDetails : undefined,
    source: JSON.parse(row.source) as MemorySource, cloudAllowed: row.cloudAllowed === 1 }
}

function searchTerms(text: string, relevantOnly: boolean) {
  const words = text.normalize('NFC').toLocaleLowerCase('ru').match(/[\p{L}\p{N}]+/gu) ?? []
  return [...new Set(words.filter((word) => word.length >= (relevantOnly ? 3 : 1) && (!relevantOnly || !stopWords.has(word))))]
    .slice(0, 16).map((word) => `"${word.slice(0, 64)}"*`).join(' OR ')
}

export class PersistentMemory {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) { this.#db = db }

  policy(owner: string): MemoryPolicy {
    const row = this.#db.prepare('SELECT enabled, cloud_allowed FROM memory_policy WHERE owner_id = ?').get(owner)
    return { enabled: row?.enabled !== 0, cloudAllowed: row?.cloud_allowed === 1 }
  }

  setPolicy(owner: string, policy: MemoryPolicy) {
    this.#db.prepare(`INSERT INTO memory_policy VALUES (?, ?, ?) ON CONFLICT(owner_id)
      DO UPDATE SET enabled = excluded.enabled, cloud_allowed = excluded.cloud_allowed`)
      .run(owner, +policy.enabled, +policy.cloudAllowed)
    return this.policy(owner)
  }

  get(owner: string, id: string) {
    const row = this.#db.prepare(`SELECT ${fields} FROM memory_entries m WHERE m.owner_id = ? AND m.id = ?`).get(owner, id) as Row | undefined
    return row && entry(row)
  }

  page(owner: string, q: string, category: MemoryCategory | undefined, offset: number) {
    const terms = searchTerms(q, false)
    const categoryScope = 'm.owner_id = ? AND (? IS NULL OR m.category = ?)'
    const args = [owner, category ?? null, category ?? null] as const
    const from = terms
      ? `FROM memory_fts JOIN memory_entries m ON m.rowid = memory_fts.rowid WHERE memory_fts MATCH ? AND m.status = 'confirmed' AND ${categoryScope}`
      : `FROM memory_entries m WHERE ${categoryScope}`
    const parameters = terms ? [terms, ...args] : args
    const entries = q && !terms ? [] : (this.#db.prepare(`SELECT ${fields} ${from}
      ORDER BY ${terms ? 'bm25(memory_fts, 5, 1),' : ''} m.updated_at DESC, m.id DESC LIMIT ? OFFSET ?`)
      .all(...parameters, pageSize, offset) as Row[]).map(entry)
    const total = q && !terms ? 0 : Number(this.#db.prepare(`SELECT count(*) AS total ${from}`).get(...parameters)?.total)
    const counts = Object.fromEntries(memoryCategories.map((key) => [key, 0])) as Record<MemoryCategory, number>
    for (const row of this.#db.prepare('SELECT category, count(*) AS total FROM memory_entries WHERE owner_id = ? GROUP BY category').all(owner)) {
      if (isMemoryCategory(row.category)) counts[row.category] = Number(row.total)
    }
    return { entries, total, counts, policy: this.policy(owner) }
  }

  export(owner: string) {
    return (this.#db.prepare(`SELECT ${fields} FROM memory_entries m WHERE m.owner_id = ? ORDER BY m.updated_at DESC, m.id DESC`)
      .all(owner) as Row[]).map(entry)
  }

  save(owner: string, draft: MemoryDraft, source: MemorySource, previous?: { id: string; revision: number }) {
    const key = titleKey(draft.title)
    const project = draft.project ? JSON.stringify(draft.project) : null
    const searchText = [draft.text, ...Object.values(draft.project ?? {})].join(' ')
    const updated = Date.now()
    const duplicate = () => this.#db.prepare(`SELECT 1 FROM memory_entries WHERE owner_id = ? AND category = ?
      AND title_key = ? AND status = 'confirmed' AND (? IS NULL OR id <> ?)`)
      .get(owner, draft.category, key, previous?.id ?? null, previous?.id ?? null)
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      if (draft.status === 'confirmed' && duplicate()) throw new CoreError('memory_conflict')
      const id = previous?.id ?? randomUUID()
      const content = [draft.category, draft.title, key, draft.text, project, searchText, draft.status, +draft.cloudAllowed] as const
      if (previous) {
        const result = this.#db.prepare(`UPDATE memory_entries SET category = ?, title = ?, title_key = ?, text = ?, project = ?, search_text = ?,
          status = ?, cloud_allowed = ?, updated_at = ?, revision = revision + 1 WHERE owner_id = ? AND id = ? AND revision = ?`)
          .run(...content, updated, owner, id, previous.revision)
        if (!result.changes) throw new CoreError(this.get(owner, id) ? 'conflict' : 'not_found')
      } else {
        const count = this.#db.prepare('SELECT count(*) AS total FROM memory_entries WHERE owner_id = ?').get(owner)?.total
        if (Number(count) >= maximumEntries) throw new CoreError('memory_limit')
        this.#db.prepare(`INSERT INTO memory_entries (id, owner_id, category, title, title_key, text, project,
          search_text, status, cloud_allowed, source, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
          .run(id, owner, ...content, JSON.stringify(source), updated, updated)
      }
      const saved = this.get(owner, id)!
      this.#db.exec('COMMIT')
      return saved
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  remove(owner: string, id: string, revision: number) {
    if (!this.#db.prepare('DELETE FROM memory_entries WHERE owner_id = ? AND id = ? AND revision = ?').run(owner, id, revision).changes) {
      throw new CoreError(this.get(owner, id) ? 'conflict' : 'not_found')
    }
  }

  relevant(owner: string, text: string, cloud: boolean): MemoryEntry[] {
    const terms = searchTerms(text, true)
    if (!terms) return []
    const rows = this.#db.prepare(`SELECT ${fields} FROM memory_fts
      JOIN memory_entries m ON m.rowid = memory_fts.rowid WHERE memory_fts MATCH ? AND m.owner_id = ?
      AND m.status = 'confirmed' AND (? = 0 OR m.cloud_allowed = 1)
      ORDER BY bm25(memory_fts, 5, 1), m.updated_at DESC, m.id DESC LIMIT 3`)
      .all(cloud ? `title : (${terms})` : terms, owner, +cloud) as Row[]
    return rows.map(entry)
  }
}

export function memoryData(records: readonly MemoryEntry[]) {
  const excerpts = []
  let size = 2
  for (const { title, text, category, project, updatedAt } of records) {
    const data = { category, title, updatedAt, notes: Array.from(text).slice(0, project ? 120 : 520).join(''),
      ...(project && { project: Object.fromEntries(projectFields.map((key) => [key, Array.from(project[key]).slice(0, 160).join('')])) }) }
    const added = JSON.stringify(data).length + 1
    if (size + added > contextSize) continue
    size += added
    excerpts.push(data)
  }
  return JSON.stringify(excerpts)
}
