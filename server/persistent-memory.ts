import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isMemoryCategory, memoryCategories, memoryTextLimit, memoryTitleLimit, projectFieldLimit, projectFields, referencesOwnInterests,
  type MemoryActivity, type MemoryCategory, type MemoryDraft, type MemoryEntry, type MemoryPolicy, type MemoryProposal, type MemoryQuestion, type MemoryRevision, type MemorySource, type ProjectDetails } from '../shared/persistent-memory.ts'
import type { ExtractedMemory } from './memory-extraction.ts'
import { CoreError } from './errors.ts'
import { interestRelevance, isInterest, memoryColor, recalledColor } from './memory-semantics.ts'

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

export const intelligentMemoryMigration = `
  ALTER TABLE memory_policy ADD COLUMN capture_mode TEXT NOT NULL DEFAULT 'review' CHECK (capture_mode IN ('review','auto'));
  ALTER TABLE memory_policy ADD COLUMN speech_allowed INTEGER NOT NULL DEFAULT 0 CHECK (speech_allowed IN (0,1));
  ALTER TABLE memory_entries ADD COLUMN concept TEXT;
  ALTER TABLE memory_entries ADD COLUMN expires_at INTEGER;
  ALTER TABLE turns ADD COLUMN memory_refs INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX memory_confirmed_concept ON memory_entries(owner_id, concept) WHERE status = 'confirmed' AND concept IS NOT NULL;
  CREATE TABLE memory_proposals (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, signature TEXT NOT NULL, data TEXT NOT NULL,
    source TEXT NOT NULL, conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    target_id TEXT REFERENCES memory_entries(id) ON DELETE CASCADE, created_at INTEGER NOT NULL,
    UNIQUE(owner_id, signature)
  );
  CREATE INDEX memory_proposals_owner ON memory_proposals(owner_id, created_at, id);
  CREATE TABLE memory_revisions (
    entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, changed_at INTEGER NOT NULL, source TEXT NOT NULL, draft TEXT NOT NULL,
    PRIMARY KEY(entry_id, revision)
  );
  CREATE TABLE memory_turn_refs (
    conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL,
    entry_id TEXT NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, turn_id, entry_id),
    FOREIGN KEY (conversation_id, turn_id) REFERENCES turns(conversation_id, id) ON DELETE CASCADE
  );
`

const fields = 'm.id, m.category, m.title, m.text, m.project, m.status, m.cloud_allowed AS cloudAllowed, m.source, m.created_at AS createdAt, m.updated_at AS updatedAt, m.revision, m.concept, m.expires_at AS expiresAt'
type Row = Omit<MemoryEntry, 'source' | 'project' | 'cloudAllowed' | 'concept' | 'expiresAt'> & { source: string; project: string | null; cloudAllowed: number; concept: string | null; expiresAt: number | null }
const maximumEntries = 1000
const pageSize = 20
const contextSize = 2400
const proposalLimit = 80
const revisionLimit = 20
const conceptAliases: Record<string, readonly string[]> = {
  'profile.name': ['имя', 'аты', 'есімі'],
  'profile.place': ['город проживания', 'город', 'тұратын қала', 'қала'],
  'profile.profession': ['профессия', 'работа', 'мамандық'],
  'profile.employer': ['место работы', 'работодатель', 'жұмыс орны'],
  'preference.color': ['любимый цвет', 'мой любимый цвет', 'предпочтительный цвет', 'цвет', 'сүйікті түс', 'сүйікті түсім', 'ұнататын түс', 'ұнататын түсім', 'түс'],
  'preference.drink': ['любимый напиток', 'напиток', 'сүйікті сусын', 'сусын'],
  'preference.language': ['язык общения', 'язык', 'қарым қатынас тілі', 'тіл'],
}
const equivalentValues = [
  ['синий', 'синяя', 'көк', 'көк түс'], ['зеленый', 'зеленая', 'жасыл', 'жасыл түс'], ['красный', 'красная', 'қызыл', 'қызыл түс'],
  ['белый', 'белая', 'ақ'], ['черный', 'черная', 'қара'], ['чай', 'шай'], ['кофе', 'кофе ішемін'],
]
const expansions = [
  ['этап', 'стадия', 'фаза', 'кезең', 'саты'], ['проект', 'жоба'], ['работа', 'профессия', 'мамандық', 'жұмыс'],
  ['цель', 'мақсат'], ['задача', 'тапсырма'], ['следующий', 'келесі'], ['проблема', 'ограничение', 'шектеу'],
  ['синий', 'көк'], ['зеленый', 'жасыл'], ['красный', 'қызыл'], ['напиток', 'сусын'], ['цвет', 'түс'],
]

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
    if (!text && !Object.values(project).some(Boolean)) throw new CoreError('invalid_request')
  } else if (!text || values.project !== undefined) throw new CoreError('invalid_request')
  assertNoMemorySecrets([title, text, ...Object.values(project ?? {})].join(' '))
  return { category, title, text, project, status, cloudAllowed }
}

function entry({ concept, expiresAt, ...row }: Row): MemoryEntry {
  return { ...row, project: row.project ? JSON.parse(row.project) as ProjectDetails : undefined,
    source: JSON.parse(row.source) as MemorySource, cloudAllowed: row.cloudAllowed === 1,
    ...(concept && { concept }), ...(expiresAt !== null && { expiresAt }) }
}

function sameValue(a: string, b: string) {
  const left = titleKey(a)
  const right = titleKey(b)
  return left === right || equivalentValues.some((values) => values.includes(left) && values.includes(right))
}

function snapshot(entry: MemoryEntry): MemoryDraft {
  const { category, title, text, project, status, cloudAllowed } = entry
  return { category, title, text, project, status, cloudAllowed }
}

function contentFingerprint({ category, title, text, project, status, concept, expiresAt }: MemoryEntry) {
  return createHash('sha256').update(JSON.stringify([category, title, text, project, status, concept, expiresAt])).digest('hex')
}

type Candidate = Omit<MemoryProposal, 'id' | 'createdAt' | 'source'> & { baseline?: string }
type ProposalRow = { id: string; data: string; source: string; createdAt: number }
function proposal(row: ProposalRow) {
  const { baseline, batchId, draft, evidence, sensitive, conflict, target, concept, expiresAt } = JSON.parse(row.data) as Candidate
  const item: MemoryProposal = { id: row.id, createdAt: row.createdAt, source: JSON.parse(row.source) as MemorySource,
    batchId, draft, evidence, sensitive, conflict, target, concept, expiresAt }
  return { item, baseline }
}

function searchTerms(text: string, relevantOnly: boolean, expand = false) {
  const words = text.normalize('NFC').toLocaleLowerCase('ru').match(/[\p{L}\p{N}]+/gu) ?? []
  const filtered = words.filter((word) => word.length >= (relevantOnly ? 3 : 1) && (!relevantOnly || !stopWords.has(word)))
  const related = expand ? expansions.filter((group) => filtered.some((word) => group.some((variant) =>
    variant.length >= 3 && word.startsWith(variant)))).flat() : []
  return [...new Set([...filtered, ...related])].slice(0, 24).map((word) => `"${word.slice(0, 64)}"*`).join(' OR ')
}

export class PersistentMemory {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) { this.#db = db }

  policy(owner: string): MemoryPolicy {
    const row = this.#db.prepare('SELECT enabled, cloud_allowed, capture_mode, speech_allowed FROM memory_policy WHERE owner_id = ?').get(owner)
    return { enabled: row?.enabled !== 0, cloudAllowed: row?.cloud_allowed === 1,
      ...(row?.capture_mode === 'auto' && { capture: 'auto' as const }),
      ...(row?.speech_allowed === 1 && { speechAllowed: true }) }
  }

  setPolicy(owner: string, policy: MemoryPolicy) {
    this.#db.prepare(`INSERT INTO memory_policy (owner_id, enabled, cloud_allowed, capture_mode, speech_allowed)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_id) DO UPDATE SET enabled = excluded.enabled,
      cloud_allowed = excluded.cloud_allowed, capture_mode = excluded.capture_mode, speech_allowed = excluded.speech_allowed`)
      .run(owner, +policy.enabled, +policy.cloudAllowed, policy.capture ?? 'review', +Boolean(policy.speechAllowed))
    return this.policy(owner)
  }

  get(owner: string, id: string) {
    const row = this.#db.prepare(`SELECT ${fields} FROM memory_entries m WHERE m.owner_id = ? AND m.id = ?`).get(owner, id) as Row | undefined
    return row && entry(row)
  }

  page(owner: string, q: string, category: MemoryCategory | undefined, offset: number) {
    const terms = searchTerms(q, false, true)
    const categoryScope = 'm.owner_id = ? AND (? IS NULL OR m.category = ?)'
    const args = [owner, category ?? null, category ?? null] as const
    const from = terms
      ? `FROM memory_fts JOIN memory_entries m ON m.rowid = memory_fts.rowid WHERE memory_fts MATCH ? AND m.status = 'confirmed' AND (m.expires_at IS NULL OR m.expires_at > ?) AND ${categoryScope}`
      : `FROM memory_entries m WHERE ${categoryScope}`
    const parameters = terms ? [terms, Date.now(), ...args] : args
    const entries = q && !terms ? [] : (this.#db.prepare(`SELECT ${fields} ${from}
      ORDER BY ${terms ? 'bm25(memory_fts, 5, 1),' : ''} m.updated_at DESC, m.id DESC LIMIT ? OFFSET ?`)
      .all(...parameters, pageSize, offset) as Row[]).map(entry)
    const total = q && !terms ? 0 : Number(this.#db.prepare(`SELECT count(*) AS total ${from}`).get(...parameters)?.total)
    const counts = Object.fromEntries(memoryCategories.map((key) => [key, 0])) as Record<MemoryCategory, number>
    for (const row of this.#db.prepare('SELECT category, count(*) AS total FROM memory_entries WHERE owner_id = ? GROUP BY category').all(owner)) {
      if (isMemoryCategory(row.category)) counts[row.category] = Number(row.total)
    }
    return { entries, total, counts, policy: this.policy(owner), proposals: this.proposals(owner) }
  }

  export(owner: string) {
    return (this.#db.prepare(`SELECT ${fields} FROM memory_entries m WHERE m.owner_id = ? ORDER BY m.updated_at DESC, m.id DESC`)
      .all(owner) as Row[]).map(entry)
  }

  #transaction<T>(change: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = change()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  save(owner: string, draft: MemoryDraft, source: MemorySource, previous?: { id: string; revision: number }) {
    return this.#transaction(() => {
      // A manual edit preserves provenance of the saved fact. Accepted proposals
      // pass a new source explicitly through the internal write.
      const original = previous && this.get(owner, previous.id)
      return this.#save(owner, draft, original ? original.source : source, previous)
    })
  }

  #save(owner: string, draft: MemoryDraft, source: MemorySource, previous?: { id: string; revision: number },
    meta?: { concept?: string; expiresAt?: number }) {
    const key = titleKey(draft.title)
    const before = previous ? this.get(owner, previous.id) : undefined
    if (previous && before?.revision !== previous.revision) throw new CoreError(before ? 'conflict' : 'not_found')
    const concept = meta?.concept ?? (before?.category === draft.category ? before.concept : undefined) ?? Object.keys(conceptAliases).find((id) =>
      id.startsWith(draft.category === 'profile' ? 'profile.' : draft.category === 'preferences' ? 'preference.' : '-')
      && conceptAliases[id].includes(key))
    const expiry = meta ? meta.expiresAt ?? null : before?.expiresAt ?? null
    if (draft.status === 'confirmed' && this.#db.prepare(`SELECT 1 FROM memory_entries WHERE owner_id = ?
      AND (category = ? AND title_key = ? OR concept = ?) AND status = 'confirmed' AND (? IS NULL OR id <> ?)`)
      .get(owner, draft.category, key, concept ?? null, previous?.id ?? null, previous?.id ?? null)) throw new CoreError('memory_conflict')
    const id = previous?.id ?? randomUUID()
    const now = Date.now()
    const project = draft.project ? JSON.stringify(draft.project) : null
    const searchText = [draft.text, ...Object.values(draft.project ?? {})].join(' ')
    const content = [draft.category, draft.title, key, draft.text, project, searchText, draft.status,
      +draft.cloudAllowed, concept ?? null, expiry, JSON.stringify(source), now] as const
    if (before) {
      const previousDraft = snapshot(before)
      if (JSON.stringify({ ...previousDraft, cloudAllowed: false }) !== JSON.stringify({ ...snapshot({ ...before, ...draft }), cloudAllowed: false })) {
        this.#db.prepare('INSERT INTO memory_revisions VALUES (?, ?, ?, ?, ?)')
          .run(id, before.revision, now, JSON.stringify(before.source), JSON.stringify(previousDraft))
        this.#db.prepare(`DELETE FROM memory_revisions WHERE entry_id = ? AND revision NOT IN (
          SELECT revision FROM memory_revisions WHERE entry_id = ? ORDER BY revision DESC LIMIT ?
        )`).run(id, id, revisionLimit)
      }
      this.#db.prepare(`UPDATE memory_entries SET category = ?, title = ?, title_key = ?, text = ?, project = ?, search_text = ?,
        status = ?, cloud_allowed = ?, concept = ?, expires_at = ?, source = ?, updated_at = ?, revision = revision + 1
        WHERE owner_id = ? AND id = ?`).run(...content, owner, id)
    } else {
      const count = this.#db.prepare('SELECT count(*) AS total FROM memory_entries WHERE owner_id = ?').get(owner)?.total
      if (Number(count) >= maximumEntries) throw new CoreError('memory_limit')
      this.#db.prepare(`INSERT INTO memory_entries (id, owner_id, category, title, title_key, text, project,
        search_text, status, cloud_allowed, concept, expires_at, source, updated_at, created_at, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(id, owner, ...content, now)
    }
    return this.get(owner, id)!
  }

  revisions(owner: string, id: string): MemoryRevision[] {
    if (!this.get(owner, id)) throw new CoreError('not_found')
    const rows = this.#db.prepare('SELECT revision, changed_at AS changedAt, source, draft FROM memory_revisions WHERE entry_id = ? ORDER BY revision DESC')
      .all(id) as { revision: number; changedAt: number; source: string; draft: string }[]
    return rows.map((row) => ({ ...row, source: JSON.parse(row.source) as MemorySource, draft: JSON.parse(row.draft) as MemoryDraft }))
  }

  remove(owner: string, id: string, revision: number) {
    if (!this.#db.prepare('DELETE FROM memory_entries WHERE owner_id = ? AND id = ? AND revision = ?').run(owner, id, revision).changes) {
      throw new CoreError(this.get(owner, id) ? 'conflict' : 'not_found')
    }
  }

  proposals(owner: string): MemoryProposal[] {
    const rows = this.#db.prepare('SELECT id, data, source, created_at AS createdAt FROM memory_proposals WHERE owner_id = ? ORDER BY created_at DESC, rowid LIMIT ?')
      .all(owner, proposalLimit) as ProposalRow[]
    return rows.map((row) => {
      const { item } = proposal(row)
      const before = item.target && this.get(owner, item.target.id)
      return before ? { ...item, before: snapshot(before) } : item
    })
  }

  #match(owner: string, candidate: ExtractedMemory) {
    const aliases = [...new Set([titleKey(candidate.draft.title), ...(conceptAliases[candidate.concept ?? ''] ?? [])])]
    const sameTitle = this.#db.prepare(`SELECT ${fields} FROM memory_entries m WHERE m.owner_id = ? AND m.status = 'confirmed'
      AND (m.concept = ? OR m.category = ? AND m.title_key IN (SELECT value FROM json_each(?)))
      ORDER BY (m.concept IS NULL OR m.concept <> ?) ASC, m.updated_at DESC LIMIT 1`)
      .get(owner, candidate.concept ?? null, candidate.draft.category, JSON.stringify(aliases), candidate.concept ?? '') as Row | undefined
    return sameTitle && entry(sameTitle)
  }

  #comparison(owner: string, candidate: ExtractedMemory) {
    const target = this.#match(owner, candidate)
    if (!target) return { target, draft: candidate.draft, duplicate: false, conflict: false }
    if (!target.project || !candidate.draft.project) {
      const color = candidate.concept === 'preference.color' && memoryColor(candidate.draft.text)
      const sameColor = color && color.color.id === memoryColor(target.text)?.color.id
      return { target, draft: candidate.draft,
        duplicate: (sameColor || sameValue(target.text, candidate.draft.text)) && (!target.expiresAt || target.expiresAt > Date.now()), conflict: true }
    }
    const patch = candidate.draft.project
    const keys = projectFields.filter((key) => patch[key] && !sameValue(patch[key], target.project![key]))
    const project = { ...target.project }
    for (const key of keys) project[key] = patch[key]
    return { target, draft: { ...candidate.draft, title: target.title, text: candidate.draft.text || target.text, project },
      duplicate: keys.length === 0 && (!candidate.draft.text || sameValue(candidate.draft.text, target.text)),
      conflict: keys.some((key) => Boolean(target.project![key])) }
  }

  capture(owner: string, items: readonly ExtractedMemory[], source: MemorySource, onboarding = false): MemoryActivity {
    return this.#transaction(() => {
      const activity: MemoryActivity = { proposed: 0, saved: 0 }
      const policy = this.policy(owner)
      const conversation = source.kind === 'conversation' ? source.conversationId : null
      if (!policy.enabled || conversation && !this.#db.prepare('SELECT 1 FROM conversations WHERE owner_id = ? AND id = ? AND memory_enabled = 1')
        .get(owner, conversation)) return activity
      let pending = Number(this.#db.prepare('SELECT count(*) AS total FROM memory_proposals WHERE owner_id = ?').get(owner)?.total)
      const conflictingConcepts = new Set(items.flatMap((item, index) => item.concept &&
        items.slice(index + 1).some((other) => other.concept === item.concept && JSON.stringify(other.draft) !== JSON.stringify(item.draft))
        ? [item.concept] : []))
      for (const raw of items) {
        let draftInput: MemoryDraft
        try {
          draftInput = readMemoryDraft(raw.draft)
        } catch (error) {
          if (error instanceof CoreError && (error.code === 'invalid_request' || error.code === 'memory_secret')) continue
          throw error
        }
        const item = { ...raw, draft: draftInput }
        const { target, draft, duplicate, conflict: replaces } = this.#comparison(owner, item)
        const conflict = replaces || Boolean(item.concept && conflictingConcepts.has(item.concept))
        if (duplicate) continue
        const signature = JSON.stringify([item.concept, titleKey(item.draft.title), titleKey(item.draft.text), item.draft.project])
        if (this.#db.prepare('SELECT 1 FROM memory_proposals WHERE owner_id = ? AND signature = ?').get(owner, signature)) continue
        const prior = item.concept && (this.#db.prepare(`SELECT id, data, source, created_at AS createdAt FROM memory_proposals
          WHERE owner_id = ? AND json_extract(data, '$.concept') = ?`).all(owner, item.concept) as ProposalRow[]).map((row) => proposal(row).item)
        if (prior && !draft.project && prior.some((pendingItem) => sameValue(pendingItem.draft.text, draft.text))) continue
        const conflictingPending = (prior || []).filter((pendingItem) => {
          const previousProject = pendingItem.draft.project
          return previousProject && draft.project
            ? projectFields.some((key) => previousProject[key] && draft.project![key] && !sameValue(previousProject[key], draft.project![key]))
            : true
        })
        const pendingConflict = conflictingPending.length > 0
        for (const pendingItem of conflictingPending) {
          if (!pendingItem.conflict) this.#db.prepare(`UPDATE memory_proposals SET data = json_set(data, '$.conflict', json('true'))
            WHERE owner_id = ? AND id = ?`).run(owner, pendingItem.id)
        }
        const sensitive = item.sensitive || Boolean(target && target.category === 'profile')
        if (!onboarding && policy.capture === 'auto' && !item.reviewOnly && !sensitive && !conflict && !pendingConflict) {
          const count = Number(this.#db.prepare('SELECT count(*) AS total FROM memory_entries WHERE owner_id = ?').get(owner)?.total)
          if (target || count < maximumEntries) {
            this.#save(owner, draft, source, target, item)
            activity.saved++
            continue
          }
        }
        if (pending >= proposalLimit) continue
        activity.batchId ??= randomUUID()
        const proposalData: Candidate = { ...item, draft, batchId: activity.batchId, sensitive, conflict: conflict || pendingConflict,
          ...(target && { target: { id: target.id, revision: target.revision }, baseline: contentFingerprint(target) }) }
        this.#db.prepare('INSERT INTO memory_proposals VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), owner, signature, JSON.stringify(proposalData), JSON.stringify(source), conversation, target?.id ?? null, Date.now())
        pending++
        activity.proposed++
      }
      return activity
    })
  }

  resolveProposals(owner: string, ids: readonly string[], accept: boolean, confirmed: boolean, sensitiveConfirmed: boolean) {
    return this.#transaction(() => {
      const selected = ids.map((id) => {
        const row = this.#db.prepare('SELECT id, data, source, created_at AS createdAt FROM memory_proposals WHERE owner_id = ? AND id = ?')
          .get(owner, id) as ProposalRow | undefined
        if (!row) throw new CoreError('not_found')
        return proposal(row)
      })
      const now = Date.now()
      if (accept && (!confirmed || !this.policy(owner).enabled ||
        selected.some(({ item }) => (item.sensitive || item.conflict) && !sensitiveConfirmed))) throw new CoreError('memory_consent')
      const changed: MemoryEntry[] = []
      for (const { item, baseline } of selected) {
        if (accept) {
          if (item.expiresAt && item.expiresAt <= now) throw new CoreError('conflict')
          if (item.source.kind === 'conversation' && !this.#db.prepare(
            'SELECT 1 FROM conversations WHERE id = ? AND owner_id = ? AND memory_enabled = 1',
          ).get(item.source.conversationId, owner)) throw new CoreError('memory_consent')
          const current = this.#match(owner, item)
          if (current?.id !== item.target?.id || (current && current.revision !== item.target?.revision &&
            (!baseline || contentFingerprint(current) !== baseline))) throw new CoreError('conflict')
          changed.push(this.#save(owner, { ...item.draft, cloudAllowed: false }, item.source, current, item))
        }
        this.#db.prepare('DELETE FROM memory_proposals WHERE owner_id = ? AND id = ?').run(owner, item.id)
      }
      return changed
    })
  }

  recall(owner: string, question: MemoryQuestion): MemoryEntry[] {
    const { category, query, concept } = question
    if (question.interests) return this.#interests(owner, query ?? '', false, 6)
    const modifiers = new Set(['каком', 'какой', 'какую', 'наш', 'нашего', 'нашем', 'біздің', 'қай', 'қандай', 'қазір',
      'на', 'мы', 'остановились', 'тоқтадық', 'где', 'фаза', 'статус', 'жерде'])
    const name = query && titleKey(query).split(' ').filter((word) => !modifiers.has(word) &&
      !/^(?:проект|жоба|этап|стади|кезең|саты)/u.test(word)).join(' ')
    const specific = name && searchTerms(name, true)
    const aliases = JSON.stringify(conceptAliases[concept ?? ''] ?? [])
    const queryScope = specific ? 'AND m.rowid IN (SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?)' : ''
    const rows = this.#db.prepare(`SELECT ${fields} FROM memory_entries m WHERE m.owner_id = ? AND m.category = ?
      AND m.status = 'confirmed' AND (m.expires_at IS NULL OR m.expires_at > ?)
      AND (? IS NULL OR m.concept = ? OR m.title_key IN (SELECT value FROM json_each(?)))
      ${queryScope} ORDER BY (m.concept IS NOT NULL AND m.concept = ?) DESC, m.updated_at DESC, m.id DESC LIMIT 6`)
      .all(owner, category, Date.now(), concept ?? null, concept ?? null, aliases, ...(specific ? [`title : (${specific})`] : []), concept ?? null) as Row[]
    if (concept && rows[0]?.concept === concept) return [entry(rows[0])]
    return rows.map(entry)
  }

  #interests(owner: string, query: string, cloud: boolean, limit: number) {
    const rows = this.#db.prepare(`SELECT ${fields} FROM memory_entries m WHERE m.owner_id = ? AND m.category = 'preferences'
      AND m.status = 'confirmed' AND (? = 0 OR m.cloud_allowed = 1) AND (m.expires_at IS NULL OR m.expires_at > ?)
      ORDER BY m.updated_at DESC, m.id DESC`).all(owner, +cloud, Date.now()) as Row[]
    return rows.map(entry).filter(isInterest)
      .sort((left, right) => interestRelevance(right, query) - interestRelevance(left, query)).slice(0, limit)
  }

  rememberTurnReferences(conversation: string, turn: string, records: readonly MemoryEntry[]) {
    const insert = this.#db.prepare('INSERT INTO memory_turn_refs VALUES (?, ?, ?, ?)')
    for (const { id, revision } of records) insert.run(conversation, turn, id, revision)
  }

  turnReferences(owner: string, conversation: string, turn: string): MemoryEntry[] {
    return (this.#db.prepare(`SELECT ${fields} FROM memory_turn_refs r JOIN memory_entries m ON m.id = r.entry_id
      WHERE r.conversation_id = ? AND r.turn_id = ? AND m.owner_id = ? AND m.revision = r.revision
      AND (m.expires_at IS NULL OR m.expires_at > ?)`).all(conversation, turn, owner, Date.now()) as Row[]).map(entry)
  }

  relevant(owner: string, text: string, cloud: boolean): MemoryEntry[] {
    if (referencesOwnInterests(text)) return this.#interests(owner, text, cloud, 3)
    const terms = searchTerms(text, true, !cloud)
    if (!terms) return []
    const rows = this.#db.prepare(`SELECT ${fields} FROM memory_fts
      JOIN memory_entries m ON m.rowid = memory_fts.rowid WHERE memory_fts MATCH ? AND m.owner_id = ?
      AND m.status = 'confirmed' AND (? = 0 OR m.cloud_allowed = 1) AND (m.expires_at IS NULL OR m.expires_at > ?)
      ORDER BY bm25(memory_fts, 5, 1), m.updated_at DESC, m.id DESC LIMIT 3`)
      .all(cloud ? `title : (${terms})` : terms, owner, +cloud, Date.now()) as Row[]
    return rows.map(entry)
  }
}

export function memoryData(records: readonly MemoryEntry[]) {
  const excerpts = []
  let size = 2
  for (const { title, text, category, concept, project, updatedAt } of records) {
    const notes = concept === 'preference.color' ? recalledColor(text) : text
    const data = { category, title, concept, updatedAt, notes: Array.from(notes).slice(0, project ? 120 : 520).join(''),
      ...(project && { project: Object.fromEntries(projectFields.map((key) => [key, Array.from(project[key]).slice(0, 160).join('')])) }) }
    const added = JSON.stringify(data).length + 1
    if (size + added > contextSize) continue
    size += added
    excerpts.push(data)
  }
  return JSON.stringify(excerpts)
}
