import { learningMigration } from './knowledge/learning-store.ts'
import { KnowledgeStore, knowledgeMigration } from './knowledge/store.ts'
import { AccountabilityStore, accountabilityMigration } from './accountability/store.ts'
import { AcademyStore, academyMigration, interruptAcademy } from './academy/store.ts'
import { FactoryStore, factoryMigration, interruptFactory } from './factory/store.ts'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { canContinue, defaultReplyProfile, MOCK_MODEL, type CloudConsentMode, type Conversation, type ConversationDetail, type Locale, type ReplyProfile, type Turn, type TurnError, type TurnStatus } from '../shared/protocol.ts'
import { defaultVoice, sttConsent, ttsConsent, type VoiceSettings, type VoiceStage } from '../shared/voice.ts'
import { Billing, billingMigration, type Reservation, type Settlement } from './billing.ts'
import { publicReply } from './public-reply.ts'
import { intelligentMemoryMigration, PersistentMemory, persistentMemoryMigration } from './persistent-memory.ts'
import type { MemoryEntry } from '../shared/persistent-memory.ts'
import type { InternetMode, InternetProvider, ResearchSource } from '../shared/internet.ts'
import type { ToolName, ToolOutcome } from './internet/tools.ts'
import { CoreError } from './errors.ts'
import { storageDiagnostics } from './diagnostics.ts'
import { AgentStore, agentChargeGroup, agentDiagnosticsMigration, agentMigration, coordinationMigration, interruptAgentWork } from './agents/store.ts'
import { AutonomyStore, autonomyMigration } from './autonomy/store.ts'
import { RemoteStore, remoteMigration } from './remote/store.ts'
import type { ScheduleDraft } from '../shared/autonomy.ts'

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
  `ALTER TABLE model_charges ADD COLUMN stage TEXT NOT NULL DEFAULT 'text' CHECK (stage IN ('text', 'stt', 'tts'));
  ALTER TABLE model_charges ADD COLUMN group_id TEXT;
  CREATE INDEX charge_group ON model_charges(owner_id, coalesce(group_id, turn_id));
  ALTER TABLE turns ADD COLUMN voice_group TEXT;
  CREATE TABLE voice_settings (owner_id TEXT PRIMARY KEY, config TEXT NOT NULL);
  CREATE TABLE voice_operations (
    owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, id TEXT NOT NULL,
    stage TEXT NOT NULL CHECK (stage IN ('stt', 'tts')),
    state TEXT NOT NULL CHECK (state IN ('running', 'ready', 'done', 'failed')),
    auto_for TEXT, used_by TEXT, created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, id), UNIQUE (owner_id, conversation_id, auto_for)
  );`,
  'ALTER TABLE turns ADD COLUMN original_transcript TEXT;',
  persistentMemoryMigration,
  intelligentMemoryMigration,
  `ALTER TABLE turns ADD COLUMN research_sources TEXT;
  CREATE TABLE internet_policy (
    owner_id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK (mode IN ('off', 'confirm', 'auto')),
    provider TEXT NOT NULL CHECK (provider IN ('wikimedia', 'brave'))
  );
  CREATE TABLE internet_events (
    sequence INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL, turn_id TEXT NOT NULL,
    tool TEXT NOT NULL, outcome TEXT NOT NULL, happened_at INTEGER NOT NULL,
    FOREIGN KEY (conversation_id, turn_id) REFERENCES turns(conversation_id, id) ON DELETE CASCADE
  );
  CREATE INDEX internet_event_owner ON internet_events(owner_id, sequence DESC);`,
  `CREATE TABLE recovery_finance (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), archived_at INTEGER NOT NULL, restored_at INTEGER NOT NULL
  );`,
  agentMigration,
  agentDiagnosticsMigration,
  coordinationMigration,
  autonomyMigration,
  remoteMigration,
  factoryMigration,
  academyMigration,
  accountabilityMigration,
  knowledgeMigration,
  learningMigration,
]
export const dataSchemaVersion = migrations.length

export function initializeSchema(db: DatabaseSync, from: number, through = dataSchemaVersion) {
  if (!Number.isInteger(from) || from < 0 || from > through || through > dataSchemaVersion) throw new Error('memory_version')
  for (let version = from; version < through; version++) {
    db.exec(migrations[version])
    db.exec(`PRAGMA user_version = ${version + 1}`)
  }
}
const conversationFields = 'id, title, updated_at AS updatedAt, model, cloud_text_allowed AS cloudTextAllowed, memory_enabled AS memoryEnabled'
type ConversationRow = Omit<Conversation, 'cloudTextAllowed' | 'memoryEnabled'> & { cloudTextAllowed: number; memoryEnabled: number }

function savedConversation(row: ConversationRow): Conversation {
  return { ...row, cloudTextAllowed: row.cloudTextAllowed === 1, memoryEnabled: row.memoryEnabled === 1 }
}
const turnFields = 'id, conversation_id AS conversationId, input, output, status, error, continued_from AS continuedFrom, original_transcript AS originalTranscript, memory_isolated AS isolated, research_sources AS sources, agent_task_id AS agentId, agent_proposal AS proposal, schedule_draft AS draft'
type TurnRow = Omit<Turn, 'memoryIsolated' | 'researchSources' | 'agentTaskId' | 'agentProposal' | 'agentProgress' | 'scheduleDraft'> & { isolated: number; sources: string | null; agentId: string | null; proposal: number; draft: string | null }
function savedTurn({ isolated, sources, agentId, proposal, draft, ...turn }: TurnRow): Turn {
  return { ...turn, ...(agentId && { agentTaskId: agentId }), ...(proposal === 1 && { agentProposal: true }), ...(isolated && { memoryIsolated: true }),
    ...(sources && { researchSources: JSON.parse(sources) as ResearchSource[] }), ...(draft && { scheduleDraft: JSON.parse(draft) as ScheduleDraft }) }
}
const historyPage = 50
const voiceDraftTtl = 30 * 60_000

export class Memory {
  readonly #db: DatabaseSync
  readonly billing: Billing
  readonly agents: AgentStore
  readonly factory: FactoryStore
  readonly academy: AcademyStore
  readonly knowledge: KnowledgeStore
  readonly accountability: AccountabilityStore
  readonly autonomy: AutonomyStore
  readonly remote: RemoteStore
  readonly persistent: PersistentMemory
  readonly #voiceDrafts = new Map<string, { conversation: string; transcript: string; expires: number }>()

  constructor(path: string) {
    this.#db = new DatabaseSync(path)
    this.billing = new Billing(this.#db)
    this.knowledge = new KnowledgeStore(this.#db)
    this.accountability = new AccountabilityStore(this.#db)
    this.agents = new AgentStore(this.#db, this.billing, this.accountability)
    this.academy = new AcademyStore(this.#db, this.billing, this.accountability)
    this.factory = new FactoryStore(this.#db, this.billing)
    this.autonomy = new AutonomyStore(this.#db)
    this.remote = new RemoteStore(this.#db)
    this.persistent = new PersistentMemory(this.#db)
    try {
      this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;')
      this.#transaction(() => {
        const version = this.#db.prepare('PRAGMA user_version').get()?.user_version
        if (typeof version !== 'number') throw new Error('memory_version')
        initializeSchema(this.#db, version)
        this.factory.seed('local-owner')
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
      this.knowledge.learning.recover()
      interruptAgentWork(this.#db)
      interruptFactory(this.#db)
      interruptAcademy(this.#db)
      this.#db.exec("UPDATE voice_operations SET state = 'failed' WHERE state = 'running'")
    })
  }

  diagnostics(owner:string) {
    return storageDiagnostics(this.#db,owner,dataSchemaVersion)
  }

  close() {
    this.#voiceDrafts.clear()
    this.#db.close()
  }

  create(owner: string, model: string = MOCK_MODEL): Conversation {
    const conversation = { id: randomUUID(), title: null, updatedAt: Date.now(), model, cloudTextAllowed: false, memoryEnabled: true }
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
      .all(id, before ?? null, id, before ?? null, historyPage + 1) as TurnRow[]
    return { conversation, turns: turns.slice(0, historyPage).reverse().map((turn) => ({
      ...savedTurn({ ...turn, output: publicReply(turn.output) }),
      ...(turn.agentId && { agentProgress: this.agents.progress(owner, turn.agentId) }),
    })), hasOlder: turns.length > historyPage }
  }

  delete(owner: string, id: string): boolean {
    const deleted = this.#transaction(() => {
      if (!this.find(owner, id)) return false
      if (this.#db.prepare("SELECT 1 FROM turns WHERE conversation_id = ? AND status = 'running'").get(id)) {
        throw new CoreError('busy')
      }
      if (this.#db.prepare("SELECT 1 FROM agent_tasks WHERE owner_id = ? AND conversation_id = ? AND state = 'running'").get(owner, id)) {
        throw new CoreError('busy')
      }
      this.#db.prepare('DELETE FROM agent_tasks WHERE owner_id = ? AND conversation_id = ?').run(owner, id)
      return this.#db.prepare('DELETE FROM conversations WHERE owner_id = ? AND id = ?').run(owner, id).changes === 1
    })
    if (deleted) {
      for (const [key, draft] of this.#voiceDrafts) {
        if (draft.conversation === id) this.#voiceDrafts.delete(key)
      }
    }
    return deleted
  }

  voiceSettings(owner: string): VoiceSettings {
    const row = this.#db.prepare('SELECT config FROM voice_settings WHERE owner_id = ?').get(owner)
    return row ? { ...defaultVoice, ...JSON.parse(String(row.config)) } : { ...defaultVoice }
  }

  setVoiceSettings(owner: string, settings: VoiceSettings) {
    this.#db.prepare(`INSERT INTO voice_settings VALUES (?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET config = excluded.config`).run(owner, JSON.stringify(settings))
  }

  requireVoiceSession(owner: string, conversation: string, session: string) {
    const row = this.#db.prepare(`SELECT 1 FROM voice_operations WHERE owner_id = ? AND conversation_id = ?
      AND id = ? AND stage = 'stt' AND state = 'ready' AND used_by IS NULL AND created_at >= ?`)
      .get(owner, conversation, session, Date.now() - voiceDraftTtl)
    if (!row) throw new CoreError('voice_session')
    const draft = this.#voiceDrafts.get(owner + ':' + session)
    return draft && draft.conversation === conversation && draft.expires >= Date.now() ? draft.transcript : undefined
  }

  voiceReply(owner: string, conversation: string, turn: string) {
    const reply = this.#db.prepare(`SELECT turns.output, turns.locale, turns.voice_group AS groupId,
      turns.memory_isolated AS isolated, turns.memory_refs AS refs, (turns.research_sources IS NOT NULL) AS publicResearch,
      turns.agent_task_id AS agentTask FROM turns
      JOIN conversations ON turns.conversation_id = conversations.id
      WHERE conversations.owner_id = ? AND turns.conversation_id = ? AND turns.id = ? AND turns.status = 'completed'`)
      .get(owner, conversation, turn) as { output: string; locale: Locale; groupId: string | null; isolated: number; refs: number; publicResearch: number; agentTask: string | null } | undefined
    if (!reply) throw new CoreError('not_found')
    if (reply.isolated && !reply.agentTask && !(reply.publicResearch && reply.groupId && !reply.refs)) {
      if (!reply.refs) throw new CoreError('not_found')
      const records = this.persistent.turnReferences(owner, conversation, turn)
      if (records.length !== reply.refs || !this.canSpeakMemory(owner, records)) throw new CoreError('memory_consent')
      this.requireMemoryAccess(owner, conversation, records, false)
    }
    let output = publicReply(reply.output)
    if (reply.agentTask && output.length > 5500) {
      const cut = output.lastIndexOf('\n\n', 5500)
      output = output.slice(0, cut > 0 ? cut : 5500) + (reply.locale === 'kk'
        ? '\n\nТолық есеп диалогта.' : '\n\nПолный отчёт в диалоге.')
    }
    return { output, locale: reply.locale,
      groupId: reply.groupId ?? (reply.agentTask ? agentChargeGroup(reply.agentTask) : null) }
  }

  canSpeakMemory(owner: string, records: readonly MemoryEntry[]) {
    return records.length > 0 && (this.voiceSettings(owner).tts === 'mock' ||
      Boolean(this.persistent.policy(owner).speechAllowed && records.every((record) => record.cloudAllowed)))

  }

  beginVoiceOperation(owner: string, conversation: string, id: string, stage: VoiceStage,
    cloud: boolean, automaticFor: string | null, reservation?: Reservation) {
    this.#transaction(() => {
      if (conversation !== 'preview' && !this.find(owner, conversation)) throw new CoreError('not_found')
      const settings = this.voiceSettings(owner)
      if (!settings.enabled || (automaticFor && !settings.autoplay)) throw new CoreError('voice_disabled')
      const selectedCloud = stage === 'stt' ? settings.stt !== 'mock' : settings.tts !== 'mock'
      if (selectedCloud !== cloud) throw new CoreError('conflict')
      if (cloud && !(stage === 'stt' ? sttConsent(settings) : ttsConsent(settings))) {
        throw new CoreError('voice_consent')
      }
      const result = this.#db.prepare(`INSERT OR IGNORE INTO voice_operations
        (owner_id, conversation_id, id, stage, state, auto_for, created_at) VALUES (?, ?, ?, ?, 'running', ?, ?)`)
        .run(owner, conversation, id, stage, automaticFor, Date.now())
      if (result.changes !== 1) throw new CoreError('conflict')
      if (reservation) this.billing.reserve(owner, conversation, id, reservation)
    })
  }

  finishVoiceOperation(owner: string, conversation: string, id: string, state: 'ready' | 'done' | 'failed', settlement?: Settlement, transcript?: string) {
    const finished = this.#transaction(() => {
      const result = this.#db.prepare(`UPDATE voice_operations SET state = ? WHERE owner_id = ?
        AND conversation_id = ? AND id = ? AND state = 'running'`).run(state, owner, conversation, id)
      if (settlement && result.changes === 1) this.billing.finish(conversation, id, settlement)
      return result.changes === 1
    })
    if (finished && state === 'ready' && transcript !== undefined) {
      const now = Date.now()
      for (const [key, draft] of this.#voiceDrafts) {
        if (draft.expires < now) this.#voiceDrafts.delete(key)
      }
      if (this.#voiceDrafts.size >= 32) {
        const oldest = this.#voiceDrafts.keys().next()
        if (!oldest.done) this.#voiceDrafts.delete(oldest.value)
      }
      this.#voiceDrafts.set(owner + ':' + id, { conversation, transcript, expires: now + voiceDraftTtl })
    }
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

  setDialogueMemory(owner: string, id: string, enabled: boolean) {
    if (!this.#db.prepare('UPDATE conversations SET memory_enabled = ? WHERE owner_id = ? AND id = ?')
      .run(+enabled, owner, id).changes) throw new CoreError('not_found')
    return { memoryEnabled: enabled }
  }

  memorySource(owner: string, conversation: string, turnId?: string) {
    return this.#db.prepare(`SELECT t.id, t.input FROM turns t JOIN conversations c ON c.id = t.conversation_id
      WHERE c.owner_id = ? AND c.id = ? AND (? IS NULL OR t.id = ?) AND t.status = 'completed'
      AND t.memory_isolated = 0 ORDER BY t.sequence DESC LIMIT 1`)
      .get(owner, conversation, turnId ?? null, turnId ?? null) as { id: string; input: string } | undefined
  }

  requireMemoryAccess(owner: string, conversation: string, records: readonly MemoryEntry[], cloud: boolean) {
    const policy = this.persistent.policy(owner)
    if (!policy.enabled || !this.find(owner, conversation)?.memoryEnabled || (cloud && !policy.cloudAllowed)) {
      throw new CoreError('memory_consent')
    }
    for (const record of records) {
      const current = this.persistent.get(owner, record.id)
      if (current?.revision !== record.revision || current.status !== 'confirmed' || (current.expiresAt !== undefined && current.expiresAt <= Date.now()) || (cloud && !current.cloudAllowed)) {
        throw new CoreError('memory_consent')
      }
    }
  }

  getTurn(conversationId: string, turnId: string): Turn | undefined {
    const row = this.#db.prepare(`SELECT ${turnFields} FROM turns WHERE conversation_id = ? AND id = ?`)
      .get(conversationId, turnId) as TurnRow | undefined
    return row && savedTurn(row)
  }

  internetPolicy(owner: string): { mode: InternetMode; provider: InternetProvider } {
    return this.#db.prepare('SELECT mode, provider FROM internet_policy WHERE owner_id = ?').get(owner) as
      { mode: InternetMode; provider: InternetProvider } | undefined ?? { mode: 'off', provider: 'wikimedia' }
  }

  setInternetPolicy(owner: string, mode: InternetMode, provider: InternetProvider) {
    this.#db.prepare(`INSERT INTO internet_policy VALUES (?, ?, ?) ON CONFLICT(owner_id) DO UPDATE SET
      mode = excluded.mode, provider = excluded.provider`).run(owner, mode, provider)
  }

  recordTool(owner: string, conversation: string, turn: string, tool: ToolName, outcome: ToolOutcome) {
    this.#db.prepare('INSERT INTO internet_events (owner_id, conversation_id, turn_id, tool, outcome, happened_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(owner, conversation, turn, tool, outcome, Date.now())
    this.#db.prepare(`DELETE FROM internet_events WHERE owner_id = ? AND sequence < coalesce(
      (SELECT sequence FROM internet_events WHERE owner_id = ? ORDER BY sequence DESC LIMIT 1 OFFSET 999), 0)`).run(owner, owner)
  }

  reserveResearchCharge(owner: string, conversationId: string, turnId: string, operation: string, reservation: Reservation) {
    return this.#transaction(() => {
      if (!this.find(owner, conversationId) || this.getTurn(conversationId, turnId)?.status !== 'running') throw new CoreError('conflict')
      return this.billing.reserve(owner, conversationId, operation, { ...reservation, group: reservation.group ?? turnId })
    })
  }

  requireContinuation(conversationId: string, turnId: string) {
    const latest = this.#db.prepare(`SELECT ${turnFields} FROM turns
      WHERE conversation_id = ? ORDER BY sequence DESC LIMIT 1`).get(conversationId) as TurnRow | undefined
    if (latest?.id !== turnId || !canContinue(savedTurn(latest))) throw new CoreError('continuation_unavailable')
  }

  agentVoiceGroup(conversation: string, id: string) {
    const row = this.#db.prepare('SELECT voice_group FROM turns WHERE conversation_id = ? AND id = ? AND agent_proposal = 1')
      .get(conversation, id)
    return typeof row?.voice_group === 'string' ? row.voice_group : undefined
  }

  proposeAgentTurn(owner: string, conversation: string, id: string, goal: string, locale: Locale, voiceSession?: string) {
    this.#transaction(() => this.writeAgentTurn(owner, conversation, id, goal, locale, true, voiceSession))
  }

  proposeScheduleTurn(owner: string, conversation: string, id: string, goal: string, locale: Locale, draft: ScheduleDraft, voiceSession?: string) {
    this.#transaction(() => {
      this.writeAgentTurn(owner, conversation, id, goal, locale, true, voiceSession)
      this.#db.prepare('UPDATE turns SET agent_proposal=0,schedule_draft=? WHERE conversation_id=? AND id=?')
        .run(JSON.stringify(draft), conversation, id)
    })
  }

  // AgentStore holds the same connection transaction when starting a task.
  writeAgentTurn(owner: string, conversation: string, id: string, goal: string, locale: Locale, proposal = false, voiceSession?: string) {
    if (!this.#db.isTransaction) throw new Error('agent_turn_transaction')
    if (!this.find(owner, conversation)) throw new CoreError('not_found')
    const existing = this.getTurn(conversation, id)
    if (existing) {
      if (proposal || !existing.agentProposal || existing.input !== goal) throw new CoreError('conflict')
      if (this.#db.prepare("SELECT 1 FROM turns WHERE conversation_id = ? AND status = 'running'").get(conversation)) throw new CoreError('busy')
      this.#db.prepare("UPDATE turns SET status = 'running', agent_task_id = ?, agent_proposal = 0 WHERE conversation_id = ? AND id = ?")
        .run(id, conversation, id)
      return
    }
    if (this.#db.prepare("SELECT 1 FROM turns WHERE conversation_id = ? AND status = 'running'").get(conversation)) throw new CoreError('busy')
    const transcript = voiceSession ? this.requireVoiceSession(owner, conversation, voiceSession) : undefined
    if (voiceSession) this.#db.prepare('UPDATE voice_operations SET used_by = ? WHERE owner_id = ? AND id = ?').run(id, owner, voiceSession)
    this.#db.prepare('UPDATE conversations SET updated_at = ?, title = coalesce(title, ?) WHERE id = ? AND owner_id = ?')
      .run(Date.now(), Array.from(goal).slice(0, 72).join(''), conversation, owner)
    this.#db.prepare(`INSERT INTO turns (id, conversation_id, input, status, locale, persona_version,
      original_transcript, voice_group, memory_isolated, agent_task_id, agent_proposal)
      VALUES (?, ?, ?, ?, ?, 'agent-coordination', ?, ?, 1, ?, ?)`)
      .run(id, conversation, goal, proposal ? 'completed' : 'running', locale, transcript ?? null, voiceSession ?? null, proposal ? null : id, +proposal)
  }

  finishAgentTurn(conversation: string, id: string, status: Exclude<TurnStatus, 'running'>, output: string, sources: readonly ResearchSource[]) {
    if (!this.#db.isTransaction) throw new Error('agent_turn_transaction')
    this.#db.prepare("UPDATE turns SET status = ?, output = ?, research_sources = ? WHERE conversation_id = ? AND id = ? AND agent_task_id = ?")
      .run(status, output, sources.length ? JSON.stringify(sources) : null, conversation, id, id)
  }

  checkpoint(conversationId: string, turnId: string, output: string) {
    this.#db.prepare("UPDATE turns SET output = ? WHERE conversation_id = ? AND id = ? AND status = 'running'")
      .run(output, conversationId, turnId)
  }

  start(owner: string, conversationId: string, turnId: string, input: string, locale: Locale, personaVersion: string,
    { reservation, confirmed = false, continuedFrom, voiceSession, records = [], isolated = false }: {
      reservation?: Reservation; confirmed?: boolean; continuedFrom?: string; voiceSession?: string; records?: readonly MemoryEntry[]; isolated?: boolean
    } = {}) {
    const charged = this.#transaction(() => {
      if (this.getTurn(conversationId, turnId)) throw new CoreError('conflict')
      // The policy may have changed while the provider counted tokens.
      if (reservation) this.requireCloudConsent(owner, conversationId, confirmed)
      if (records.length) this.requireMemoryAccess(owner, conversationId, records, Boolean(reservation))
      if (continuedFrom) this.requireContinuation(conversationId, continuedFrom)
      const original = voiceSession ? this.requireVoiceSession(owner, conversationId, voiceSession) : undefined
      if (voiceSession) {
        this.#db.prepare('UPDATE voice_operations SET used_by = ? WHERE owner_id = ? AND id = ?').run(turnId, owner, voiceSession)
      }
      const chargeId = reservation && this.billing.reserve(owner, conversationId, turnId, {
        ...reservation, group: voiceSession,
      })
      const touched = this.#db.prepare(`UPDATE conversations SET
        title = coalesce(title, ?), updated_at = ? WHERE id = ? AND owner_id = ?`)
        .run(Array.from(input.replace(/\s+/g, ' ')).slice(0, 72).join(''), Date.now(), conversationId, owner)
      if (touched.changes !== 1) throw new Error('conversation_scope')
      this.#db.prepare(`INSERT INTO turns (id, conversation_id, input, status, locale, persona_version, continued_from, voice_group, original_transcript, memory_isolated, memory_refs)
        VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`)
        .run(turnId, conversationId, input, locale, personaVersion, continuedFrom ?? null, voiceSession ?? null, original ?? null, +(isolated || records.length > 0), voiceSession ? records.length : 0)
      if (voiceSession && records.length) this.persistent.rememberTurnReferences(conversationId, turnId, records)
      return chargeId
    })
    if (voiceSession) this.#voiceDrafts.delete(owner + ':' + voiceSession)
    return charged
  }

  finish(conversationId: string, turnId: string, output: string, status: Exclude<TurnStatus, 'running'>, error: TurnError | null,
    settlement?: Settlement, researchSources?: readonly ResearchSource[]) {
    this.#transaction(() => {
      const result = this.#db.prepare(`UPDATE turns SET output = ?, status = ?, error = ?, research_sources = ?
        WHERE conversation_id = ? AND id = ? AND status = 'running'`).run(output, status, error,
          researchSources ? JSON.stringify(researchSources) : null, conversationId, turnId)
      if (settlement && result.changes === 1) this.billing.finish(conversationId, turnId, settlement)
    })
  }

  context(conversationId: string) {
    const turns = this.#db.prepare(`SELECT input, output, status, error FROM turns WHERE conversation_id = ?
      AND memory_isolated = 0 AND status IN ('completed', 'failed', 'cancelled', 'interrupted') ORDER BY sequence DESC LIMIT 12`)
      .all(conversationId) as Pick<Turn, 'input' | 'output' | 'status' | 'error'>[]
    return turns.map((turn) => ({ ...turn, output: publicReply(turn.output) }))
  }
}
