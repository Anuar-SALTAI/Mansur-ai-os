import type { ProviderCompletion } from '../../shared/agents.ts'
import type { Locale, TurnError, Usage } from '../../shared/protocol.ts'

export type ModelMessage = Readonly<{ role: 'user' | 'assistant'; content: string }>
export type ModelRequest = Readonly<{
  instructions: string
  locale: Locale
  maxOutputTokens: number
  messages: readonly ModelMessage[]
  signal: AbortSignal
  structured?: Readonly<{ name: string; schema: Record<string, unknown> }>
}>

export type RequestAccounting = {
  clientRequestId: string
  onRequestId: (id: string) => void
  onUsage: (usage: Usage) => void
  onCompletion?: (result: ProviderCompletion) => void
}

export const isProviderRequestId = (id: unknown): id is string => typeof id === 'string' && /^req_[a-zA-Z0-9_-]{1,120}$/u.test(id)

export interface ModelProvider {
  stream(request: ModelRequest, accounting?: RequestAccounting): AsyncIterable<string>
}

export interface MeteredProvider extends ModelProvider {
  countInput(request: ModelRequest,onRequestId?: (id: string)=>void): Promise<number>
}

export class ProviderError extends Error {
  readonly code: TurnError
  readonly rejected: boolean
  readonly requestId?: string
  constructor(code: TurnError, rejected = false, requestId?: string) {
    super(code)
    this.code = code
    this.rejected = rejected
    this.requestId = isProviderRequestId(requestId) ? requestId : undefined
  }
}
