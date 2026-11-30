import type { Locale, TurnError } from '../../shared/protocol.ts'

export type ModelMessage = Readonly<{ role: 'user' | 'assistant'; content: string }>
export type ModelRequest = Readonly<{
  instructions: string
  locale: Locale
  messages: readonly ModelMessage[]
  signal: AbortSignal
}>

export interface ModelProvider {
  stream(request: ModelRequest): AsyncIterable<string>
}

export class ProviderError extends Error {
  readonly code: TurnError
  constructor(code: TurnError) {
    super(code)
    this.code = code
  }
}
