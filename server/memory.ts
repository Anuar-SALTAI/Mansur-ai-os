import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { MOCK_MODEL, type Conversation, type ConversationDetail, type Locale, type Turn, type TurnError, type TurnStatus } from '../shared/protocol.ts'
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
]
const conversationFields = 'id, title, updated_at AS updatedAt, model'
const turnFields = 'id, conversation_id AS conversationId, input, output, status, error'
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
    const conversation = { id: randomUUID(), title: null, updatedAt: Date.now(), model }
    this.#db.prepare('INSERT INTO conversations (id, owner_id, updated_at, model) VALUES (?, ?, ?, ?)')
      .run(conversation.id, owner, conversation.updatedAt, model)
    return conversation
  }

  list(owner: string, before?: string) {
    const conversations = this.#db.prepare(`SELECT ${conversationFields} FROM conversations
      WHERE owner_id = ? AND (? IS NULL OR (updated_at, rowid) < (
        SELECT updated_at, rowid FROM conversations WHERE owner_id = ? AND id = ?
      )) ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(owner, before ?? null, owner, before ?? null, historyPage + 1) as Conversation[]
    return { conversations: conversations.slice(0, historyPage), hasOlder: conversations.length > historyPage }
  }

  find(owner: string, id: string): Conversation | undefined {
    return this.#db.prepare(`SELECT ${conversationFields} FROM conversations WHERE owner_id = ? AND id = ?`)
      .get(owner, id) as Conversation | undefined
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

  getTurn(conversationId: string, turnId: string): Turn | undefined {
    return this.#db.prepare(`SELECT ${turnFields} FROM turns WHERE conversation_id = ? AND id = ?`)
      .get(conversationId, turnId) as Turn | undefined
  }

  start(owner: string, conversationId: string, turnId: string, input: string, locale: Locale, personaVersion: string,
    reservation?: Reservation) {
    return this.#transaction(() => {
      if (this.getTurn(conversationId, turnId)) throw new CoreError('conflict')
      const chargeId = reservation && this.billing.reserve(owner, conversationId, turnId, reservation)
      const touched = this.#db.prepare(`UPDATE conversations SET
        title = coalesce(title, ?), updated_at = ? WHERE id = ? AND owner_id = ?`)
        .run(Array.from(input.replace(/\s+/g, ' ')).slice(0, 72).join(''), Date.now(), conversationId, owner)
      if (touched.changes !== 1) throw new Error('conversation_scope')
      this.#db.prepare(`INSERT INTO turns (id, conversation_id, input, status, locale, persona_version)
        VALUES (?, ?, ?, 'running', ?, ?)`).run(turnId, conversationId, input, locale, personaVersion)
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
    return this.#db.prepare(`SELECT input, output FROM turns WHERE conversation_id = ?
      AND status = 'completed' ORDER BY sequence DESC LIMIT 12`).all(conversationId) as { input: string; output: string }[]
  }
}
