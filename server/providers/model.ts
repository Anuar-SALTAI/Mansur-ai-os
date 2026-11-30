import type { Locale, TurnError, Usage } from '../../shared/protocol.ts'

export type ModelMessage = Readonly<{ role: 'user' | 'assistant'; content: string }>
export type ModelRequest = Readonly<{
  instructions: string
  locale: Locale
  maxOutputTokens: number
  messages: readonly ModelMessage[]
  signal: AbortSignal
}>

export type RequestAccounting = {
  clientRequestId: string
  onRequestId: (id: string) => void
  onUsage: (usage: Usage) => void
}

export interface ModelProvider {
  stream(request: ModelRequest, accounting?: RequestAccounting): AsyncIterable<string>
}

export interface MeteredProvider extends ModelProvider {
  countInput(request: ModelRequest): Promise<number>
}

export class ProviderError extends Error {
  readonly code: TurnError
  readonly rejected: boolean
  constructor(code: TurnError, rejected = false) {
    super(code)
    this.code = code
    this.rejected = rejected
  }
}
