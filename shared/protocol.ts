import type { AgentPreferences, AgentTurnProgress } from './agents.ts'
import type { ScheduleDraft } from './autonomy.ts'
import type { RemoteFlags } from './remote.ts'
import type { MemoryActivity } from './persistent-memory.ts'
import type { InternetSettings, ResearchProgress, ResearchSource } from './internet.ts'
export const API = '/api/v1'
export const MAX_MESSAGE = 4_000
export const MOCK_MODEL = 'mock'
export const MAX_BUDGET_CENTS = 100_000
export const locales = ['kk', 'ru'] as const
export type Locale = typeof locales[number]

export const cloudConsentModes = ['per-message', 'per-conversation', 'always'] as const
export type CloudConsentMode = typeof cloudConsentModes[number]

export const replyProfiles = { short: 1_000, standard: 4_096, detailed: 8_192, deep: 16_384 } as const
export type ReplyProfile = keyof typeof replyProfiles
export const defaultReplyProfile: ReplyProfile = 'standard'
export function isReplyProfile(value: unknown): value is ReplyProfile {
  return typeof value === 'string' && Object.hasOwn(replyProfiles, value)
}

export const VOICE_REPLY_MAX_TOKENS = 384
export const VOICE_REPLY_MIN_TOKENS = 96
export type BudgetLimit = {
  stage: 'text' | 'stt' | 'tts' | 'search'
  scope: 'request' | 'day' | 'month'
  requiredNanos: number
  availableNanos: number
}

export const continuationText = { ru: 'Продолжить ответ', kk: 'Жауапты жалғастыру' } as const

export type TurnStatus = 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
export type TurnError =
  | 'provider_auth'
  | 'provider_rate_limit'
  | 'provider_quota'
  | 'provider_model'
  | 'provider_unavailable'
  | 'provider_incomplete'
  | 'provider_empty'
  | 'provider_json_invalid'
  | 'provider_schema_invalid'
  | 'provider_schema_rejected'
  | 'provider_refused'
  | 'provider_connection'
  | 'provider_filtered'
  | 'provider_message_limit'
  | 'output_token_limit'
  | 'timeout'
  | 'response_limit'
  | 'internet_target'
  | 'internet_unavailable'
  | 'internet_consent'
  | 'price_unknown'
  | 'budget_limit'
  | 'server_error'
export type ErrorCode = TurnError
  | 'unauthorized'
  | 'forbidden'
  | 'invalid_request'
  | 'body_limit'
  | 'not_found'
  | 'busy'
  | 'conflict'
  | 'login_limited'
  | 'connection_lost'
  | 'cloud_disabled'
  | 'cloud_consent'
  | 'model_not_allowed'
  | 'internet_off'
  | 'internet_query'
  | 'backup_finance'
  | 'continuation_unavailable'
  | 'voice_disabled'
  | 'voice_consent'
  | 'voice_audio'
  | 'voice_length'
  | 'voice_empty'
  | 'voice_session'
  | 'memory_secret'
  | 'memory_conflict'
  | 'memory_limit'
  | 'memory_command'
  | 'memory_consent'

export type Conversation = {
  id: string
  title: string | null
  updatedAt: number
  model: string
  cloudTextAllowed: boolean
  memoryEnabled: boolean
}

export type ConversationPage = { conversations: Conversation[]; hasOlder: boolean }

export type Turn = {
  id: string
  conversationId: string
  input: string
  output: string
  status: TurnStatus
  error: TurnError | null
  continuedFrom: string | null
  originalTranscript?: string | null
  memoryIsolated?: boolean
  researchSources?: ResearchSource[]
  agentTaskId?: string
  agentProposal?: true
  scheduleDraft?: ScheduleDraft
  agentProgress?: AgentTurnProgress
}

export function canContinue(turn: Pick<Turn, 'status' | 'error' | 'output' | 'memoryIsolated'> | undefined): boolean {
  return Boolean(turn && !turn.memoryIsolated && (turn.status === 'failed' || turn.status === 'cancelled' || turn.status === 'interrupted')
    && turn.error !== 'provider_filtered' && turn.output.trim())
}

export type ConversationDetail = { conversation: Conversation; turns: Turn[]; hasOlder: boolean }
export type ProviderStatus = { provider: 'mock' | 'openai'; state: 'local' | 'unchecked' | 'available' | 'error' }

export type ModelOption = { id: string; provider: 'mock' | 'openai'; available: boolean }
export type CloudState = 'disabled' | 'unchecked' | 'available' | 'error'
export type Usage = { input: number; cached: number; cacheWrite30m: number; cacheWrite12h: number; output: number; reasoning: number }
export type Limits = { requestCents: number; dayCents: number; monthCents: number }
export type Spending = { costNanos: number; usage: Usage }
export type PendingCharge = {
  id: string; model: string; openedAt: number; reservedNanos: number; providerRequestId: string | null
  stage?: 'text' | 'stt' | 'tts' | 'search'; tariffVersion?: string
}
export type UsageReport = {
  limits: Limits
  day: Spending
  month: Spending
  remainingNanos: number
  pendingNanos: number
  activeReserveNanos?: number
  unconfirmedReserveNanos?: number
  unconfirmedReserveCount?: number
  pending: PendingCharge[]
  last: { model: string; costNanos: number | null; usage: Usage | null } | null
}
export type Settings = {
  models: ModelOption[]; cloud: CloudState; cloudConsentMode: CloudConsentMode; replyProfile: ReplyProfile; billing: UsageReport
  internet?: InternetSettings
  agentPreferences?: AgentPreferences
  remoteFlags?: RemoteFlags
}

export type TurnEvent = (
  | { type: 'started'; memoryIsolated?: true; memorySpeech?: true; agentTaskId?: string; agentProposal?: true; scheduleDraft?: ScheduleDraft }
  | { type: 'research'; stage: ResearchProgress }
  | { type: 'delta'; delta: string }
  | { type: 'finished'; status: Exclude<TurnStatus, 'running'>; error: TurnError | null; memoryActivity?: MemoryActivity; researchSources?: ResearchSource[]; budget?: BudgetLimit }
) & { conversationId: string; turnId: string }
