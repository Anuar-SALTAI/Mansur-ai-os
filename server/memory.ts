import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { canContinue, defaultReplyProfile, MOCK_MODEL, type CloudConsentMode, type Conversation, type ConversationDetail, type Locale, type ReplyProfile, type Turn, type TurnError, type TurnStatus } from '../shared/protocol.ts'
import { Billing, billingMigration, type Reservation, type Settlement } from './billing.ts'
import { CoreError } from './errors.ts'

const migrations = [
  `CREATE TABLE conversations (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT, updated_at INTEGER NOT NULL
  );
  CREATE INDEX conversation_owner ON conversations(owner_id, updated_at DESC);
  CREATE TABLE turns (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    input TEXT NOT NULL,
    output TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('running','completed','cancelled','failed','interrupted')),
    error TEXT,
    locale TEXT NOT NULL CHECK(locale IN ('kk','ru')),
    persona_version TEXT NOT NULL,
    UNIQUE(conversation_id, id)
  );
  CREATE INDEX turn_history ON turns(conversation_id, sequence DESC);
  CREATE UNIQUE INDEX one_running_turn ON turns(conversation_id) WHERE status = 'running';`,
  `ALTER TABLE conversations ADD COLUMN model TEXT NOT NULL DEFAULT 'mock';
  ${billingMigration}`,
  `ALTER TABLE conversations ADD COLUMN cloud_text_allowed INTEGER NOT NULL DEFAULT 0 CHECK (cloud_text_allowed IN (0, 1));
  CREATE TABLE cloud_consent (
    owner_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('per-message', 'per-conversation', 'always'))
  );`,
  `ALTER TABLE turns ADD COLUMN continued_from TEXT;
  CREATE TABLE reply_preferences (
    owner_id TEXT PRIMARY KEY,
    profile TEXT NOT NULL CHECK (profile IN ('short', 'standard', 'detailed', 'deep'))
  );`,
]
const conversationFields = 'id, title, updated_at AS updatedAt, model, cloud_text_allowed AS cloudTextAllowed'
type ConversationRow = Omit<Conversation, 'cloudTextAllowed'> & { cloudTextAllowed: number }

function savedConversation(row: ConversationRow): Conversation {
  return { ...row, cloudTextAllowed: row.cloudTextAllowed === 1 }
}
const turnFields = 'id, conversation_id AS conversationId, input, output, status, error, continued_from AS continuedFrom'
const historyPage = 50

export class Memory {
  readonly #db: DatabaseSync
  readonly billing: Billing

  constructor(path: string) {
    this.#db = new DatabaseSync(path)
    this.billing = new Billing(this.#db)
    try {
      this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;')
      this.#transaction(() => {
        const version = this.#db.prepare('PRAGMA user_version').get()?.user_version
        if (typeof version !== 'number' || version > migrations.length) throw new Error('memory_version')
        for (const [index, sql] of migrations.entries()) {
          if (index < version) continue
          this.#db.exec(sql)
          this.#db.exec(`PRAGMA user_version = ${index + 1}`)
        }
      })
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #transaction<T>(write: () => T): T {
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

  recoverInterrupted() {
    this.#transaction(() => {
      this.#db.exec("UPDATE turns SET status = 'interrupted' WHERE status = 'running'")
      this.billing.recoverInterrupted()
    })
  }

  close() {
    this.#db.close()
  }

  create(owner: string, model: string = MOCK_MODEL): Conversation {
    const conversation = { id: randomUUID(), title: null, updatedAt: Date.now(), model, cloudTextAllowed: false }
    this.#db.prepare('INSERT INTO conversations (id, owner_id, updated_at, model) VALUES (?, ?, ?, ?)')
      .run(conversation.id, owner, conversation.updatedAt, model)
    return conversation
  }

  list(owner: string, before?: string) {
    const conversations = this.#db.prepare(`SELECT ${conversationFields} FROM conversations
      WHERE owner_id = ? AND (? IS NULL OR (updated_at, rowid) < (
        SELECT updated_at, rowid FROM conversations WHERE owner_id = ? AND id = ?
      )) ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(owner, before ?? null, owner, before ?? null, historyPage + 1) as ConversationRow[]
    return { conversations: conversations.slice(0, historyPage).map(savedConversation), hasOlder: conversations.length > historyPage }
  }

  find(owner: string, id: string): Conversation | undefined {
    const row = this.#db.prepare(`SELECT ${conversationFields} FROM conversations WHERE owner_id = ? AND id = ?`)
      .get(owner, id) as ConversationRow | undefined
    return row && savedConversation(row)
  }

  detail(owner: string, id: string, before?: string): ConversationDetail | undefined {
    const conversation = this.find(owner, id)
    if (!conversation) return undefined
    const turns = this.#db.prepare(`SELECT ${turnFields} FROM turns
      WHERE conversation_id = ? AND (? IS NULL OR sequence < (
        SELECT sequence FROM turns WHERE conversation_id = ? AND id = ?
      )) ORDER BY sequence DESC LIMIT ?`)
      .all(id, before ?? null, id, before ?? null, historyPage + 1) as Turn[]
    return { conversation, turns: turns.slice(0, historyPage).reverse(), hasOlder: turns.length > historyPage }
  }

  delete(owner: string, id: string): boolean {
    return this.#transaction(() => {
      if (!this.find(owner, id)) return false
      if (this.#db.prepare("SELECT 1 FROM turns WHERE conversation_id = ? AND status = 'running'").get(id)) {
        throw new CoreError('busy')
      }
      return this.#db.prepare('DELETE FROM conversations WHERE owner_id = ? AND id = ?').run(owner, id).changes === 1
    })
  }

  replyProfile(owner: string): ReplyProfile {
    const row = this.#db.prepare('SELECT profile FROM reply_preferences WHERE owner_id = ?')
      .get(owner) as { profile: ReplyProfile } | undefined
    return row?.profile ?? defaultReplyProfile
  }

  setReplyProfile(owner: string, profile: ReplyProfile) {
    this.#db.prepare(`INSERT INTO reply_preferences (owner_id, profile) VALUES (?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET profile = excluded.profile`).run(owner, profile)
  }

  cloudConsentMode(owner: string): CloudConsentMode {
    const row = this.#db.prepare('SELECT mode FROM cloud_consent WHERE owner_id = ?')
      .get(owner) as { mode: CloudConsentMode } | undefined
    return row?.mode ?? 'per-message'
  }

  setCloudConsentMode(owner: string, mode: CloudConsentMode) {
    this.#transaction(() => {
      if (this.cloudConsentMode(owner) === mode) return
      this.#db.prepare(`INSERT INTO cloud_consent (owner_id, mode) VALUES (?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET mode = excluded.mode`).run(owner, mode)
      this.#db.prepare('UPDATE conversations SET cloud_text_allowed = 0 WHERE owner_id = ? AND cloud_text_allowed = 1')
        .run(owner)
    })
  }

  setConversationCloudConsent(owner: string, id: string, allowed: boolean) {
    return this.#transaction(() => {
      const conversation = this.find(owner, id)
      if (!conversation || conversation.model === MOCK_MODEL) throw new CoreError('not_found')
      if (allowed && this.cloudConsentMode(owner) !== 'per-conversation') throw new CoreError('cloud_consent')
      this.#db.prepare('UPDATE conversations SET cloud_text_allowed = ? WHERE owner_id = ? AND id = ?')
        .run(allowed ? 1 : 0, owner, id)
      return { cloudTextAllowed: allowed }
    })
  }

  requireCloudConsent(owner: string, id: string, confirmed: boolean) {
    const row = this.#db.prepare(`SELECT cloud_consent.mode, conversations.cloud_text_allowed AS allowed
      FROM conversations LEFT JOIN cloud_consent ON cloud_consent.owner_id = conversations.owner_id
      WHERE conversations.owner_id = ? AND conversations.id = ? AND conversations.model != ?`)
      .get(owner, id, MOCK_MODEL)
    if (!row) throw new CoreError('not_found')
    const mode = row.mode ?? 'per-message'
    const allowed = mode === 'always' || (mode === 'per-message' && confirmed)
      || (mode === 'per-conversation' && row.allowed === 1)
    if (!allowed) throw new CoreError('cloud_consent')
  }

  getTurn(conversationId: string, turnId: string): Turn | undefined {
    return this.#db.prepare(`SELECT ${turnFields} FROM turns WHERE conversation_id = ? AND id = ?`)
      .get(conversationId, turnId) as Turn | undefined
  }

  requireContinuation(conversationId: string, turnId: string) {
    const latest = this.#db.prepare(`SELECT ${turnFields} FROM turns
      WHERE conversation_id = ? ORDER BY sequence DESC LIMIT 1`).get(conversationId) as Turn | undefined
    if (latest?.id !== turnId || !canContinue(latest)) throw new CoreError('continuation_unavailable')
  }

  checkpoint(conversationId: string, turnId: string, output: string) {
    this.#db.prepare("UPDATE turns SET output = ? WHERE conversation_id = ? AND id = ? AND status = 'running'")
      .run(output, conversationId, turnId)
  }

  start(owner: string, conversationId: string, turnId: string, input: string, locale: Locale, personaVersion: string,
    { reservation, confirmed = false, continuedFrom }: {
      reservation?: Reservation; confirmed?: boolean; continuedFrom?: string
    } = {}) {
    return this.#transaction(() => {
      if (this.getTurn(conversationId, turnId)) throw new CoreError('conflict')
      // The policy may have changed while the provider counted tokens.
      if (reservation) this.requireCloudConsent(owner, conversationId, confirmed)
      if (continuedFrom) this.requireContinuation(conversationId, continuedFrom)
      const chargeId = reservation && this.billing.reserve(owner, conversationId, turnId, reservation)
      const touched = this.#db.prepare(`UPDATE conversations SET
        title = coalesce(title, ?), updated_at = ? WHERE id = ? AND owner_id = ?`)
        .run(Array.from(input.replace(/\s+/g, ' ')).slice(0, 72).join(''), Date.now(), conversationId, owner)
      if (touched.changes !== 1) throw new Error('conversation_scope')
      this.#db.prepare(`INSERT INTO turns (id, conversation_id, input, status, locale, persona_version, continued_from)
        VALUES (?, ?, ?, 'running', ?, ?, ?)`).run(turnId, conversationId, input, locale, personaVersion, continuedFrom ?? null)
      return chargeId
    })
  }

  finish(conversationId: string, turnId: string, output: string, status: Exclude<TurnStatus, 'running'>, error: TurnError | null,
    settlement?: Settlement) {
    this.#transaction(() => {
      const result = this.#db.prepare(`UPDATE turns SET output = ?, status = ?, error = ?
        WHERE conversation_id = ? AND id = ? AND status = 'running'`).run(output, status, error, conversationId, turnId)
      if (settlement && result.changes === 1) this.billing.finish(conversationId, turnId, settlement)
    })
  }

  context(conversationId: string) {
    return this.#db.prepare(`SELECT input, output, status, error FROM turns WHERE conversation_id = ?
      AND status IN ('completed', 'failed', 'cancelled', 'interrupted') ORDER BY sequence DESC LIMIT 12`)
      .all(conversationId) as Pick<Turn, 'input' | 'output' | 'status' | 'error'>[]
  }
}
