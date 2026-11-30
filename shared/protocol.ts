export const API = '/api/v1'
export const MAX_MESSAGE = 4_000
export const locales = ['kk', 'ru'] as const
export type Locale = typeof locales[number]

export type TurnStatus = 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
export type TurnError =
  | 'provider_auth'
  | 'provider_rate_limit'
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

export type Conversation = {
  id: string
  title: string | null
  updatedAt: number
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

export type TurnEvent = (
  | { type: 'started' }
  | { type: 'delta'; delta: string }
  | { type: 'finished'; status: Exclude<TurnStatus, 'running'>; error: TurnError | null }
) & { conversationId: string; turnId: string }
