export const API = '/api/v1'
export const MAX_MESSAGE = 4_000
export const MOCK_MODEL = 'mock'
export const MAX_BUDGET_CENTS = 100_000
export const locales = ['kk', 'ru'] as const
export type Locale = typeof locales[number]

export const cloudConsentModes = ['per-message', 'per-conversation', 'always'] as const
export type CloudConsentMode = typeof cloudConsentModes[number]

export type TurnStatus = 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
export type TurnError =
  | 'provider_auth'
  | 'provider_rate_limit'
  | 'provider_quota'
  | 'provider_model'
  | 'provider_unavailable'
  | 'provider_incomplete'
  | 'timeout'
  | 'response_limit'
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
  | 'budget_limit'
  | 'cloud_disabled'
  | 'cloud_consent'
  | 'model_not_allowed'
  | 'price_unknown'

export type Conversation = {
  id: string
  title: string | null
  updatedAt: number
  model: string
  cloudTextAllowed: boolean
}

export type ConversationPage = { conversations: Conversation[]; hasOlder: boolean }

export type Turn = {
  id: string
  conversationId: string
  input: string
  output: string
  status: TurnStatus
  error: TurnError | null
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
}
export type UsageReport = {
  limits: Limits
  day: Spending
  month: Spending
  remainingNanos: number
  pendingNanos: number
  pending: PendingCharge[]
  last: { model: string; costNanos: number | null; usage: Usage | null } | null
}
export type Settings = {
  models: ModelOption[]; cloud: CloudState; cloudConsentMode: CloudConsentMode; billing: UsageReport
}

export type TurnEvent = (
  | { type: 'started' }
  | { type: 'delta'; delta: string }
  | { type: 'finished'; status: Exclude<TurnStatus, 'running'>; error: TurnError | null }
) & { conversationId: string; turnId: string }
