import type { ErrorCode, Locale, ProviderStatus, TurnError, TurnEvent, TurnStatus } from '../shared/protocol.ts'
import { permits, type Operation, type Principal } from './access.ts'
import type { Memory } from './memory.ts'
import { persona } from './persona.ts'
import { ProviderError, type ModelMessage, type ModelProvider } from './providers/model.ts'

export class CoreError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode) {
    super(code)
    this.code = code
  }
}

type TurnInput = { conversationId: string; turnId: string; text: string; locale: Locale }
type ActiveTurn = Pick<TurnInput, 'conversationId' | 'turnId'> & {
  userId: string
  controller: AbortController
  finished: Promise<void>
}

const RESPONSE_LIMIT = 16_000
const CONTEXT_LIMIT = 24_000

async function nextChunk(iterator: AsyncIterator<string>, signal: AbortSignal) {
  signal.throwIfAborted()
  let abort: () => void = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([iterator.next(), cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function check(principal: Principal, operation: Operation) {
  if (!permits(principal, operation)) throw new CoreError('forbidden')
}

export class MansurCore {
  readonly #memory: Memory
  readonly #provider: ModelProvider
  readonly #timeoutMs: number
  #providerStatus: ProviderStatus
  #active: ActiveTurn | undefined

  constructor(memory: Memory, provider: ModelProvider, name: ProviderStatus['provider'], timeoutMs = 60_000) {
    this.#memory = memory
    this.#provider = provider
    this.#timeoutMs = timeoutMs
    this.#providerStatus = { provider: name, state: name === 'mock' ? 'local' : 'unchecked' }
  }

  providerStatus(principal: Principal) {
    check(principal, 'provider:status')
    return this.#providerStatus
  }

  list(principal: Principal, before?: string) {
    check(principal, 'conversation:list')
    if (before && !this.#memory.find(principal.userId, before)) throw new CoreError('not_found')
    return this.#memory.list(principal.userId, before)
  }

  create(principal: Principal) {
    check(principal, 'conversation:create')
    return this.#memory.create(principal.userId)
  }

  detail(principal: Principal, id: string, before?: string) {
    check(principal, 'conversation:read')
    const detail = this.#memory.detail(principal.userId, id, before)
    if (!detail) throw new CoreError('not_found')
    if (before && !this.#memory.getTurn(id, before)) throw new CoreError('not_found')
    return detail
  }

  delete(principal: Principal, id: string) {
    check(principal, 'conversation:delete')
    if (this.#active?.conversationId === id && this.#active.userId === principal.userId) throw new CoreError('busy')
    if (!this.#memory.delete(principal.userId, id)) throw new CoreError('not_found')
  }

  cancel(principal: Principal, conversationId: string, turnId: string) {
    check(principal, 'turn:cancel')
    if (!this.#memory.find(principal.userId, conversationId)) throw new CoreError('not_found')
    const active = this.#active
    if (active?.userId === principal.userId && active.conversationId === conversationId && active.turnId === turnId) {
      active.controller.abort()
      return
    }
    if (!this.#memory.getTurn(conversationId, turnId)) throw new CoreError('not_found')
  }

  async stop() {
    const active = this.#active
    active?.controller.abort()
    await active?.finished
  }

  async run(
    principal: Principal,
    input: TurnInput,
    transportSignal: AbortSignal,
    emit: (event: TurnEvent) => void,
  ) {
    check(principal, 'turn:start')
    const { conversationId, turnId, text, locale } = input
    if (!this.#memory.find(principal.userId, conversationId)) throw new CoreError('not_found')
    if (this.#memory.getTurn(conversationId, turnId)) throw new CoreError('conflict')
    if (this.#active) throw new CoreError('busy')
    transportSignal.throwIfAborted()

    const messages: ModelMessage[] = [{ role: 'user', content: text }]
    let budget = CONTEXT_LIMIT - text.length
    for (const pair of this.#memory.context(conversationId)) {
      budget -= pair.input.length + pair.output.length
      if (budget < 0) break
      messages.unshift({ role: 'user', content: pair.input }, { role: 'assistant', content: pair.output })
    }

    this.#memory.start(principal.userId, conversationId, turnId, text, locale, persona.version)
    const controller = new AbortController()
    const finish = Promise.withResolvers<void>()
    this.#active = { userId: principal.userId, conversationId, turnId, controller, finished: finish.promise }
    const deadline = AbortSignal.timeout(this.#timeoutMs)
    const signal = AbortSignal.any([controller.signal, transportSignal, deadline])
    let output = ''
    let status: Exclude<TurnStatus, 'running'> = 'completed'
    let failure: TurnError | null = null
    let iterator: AsyncIterator<string> | undefined
    try {
      emit({ type: 'started', conversationId, turnId })
      iterator = this.#provider.stream({ messages, locale, instructions: persona.instructions(locale), signal })[Symbol.asyncIterator]()
      for (;;) {
        const chunk = await nextChunk(iterator, signal)
        signal.throwIfAborted()
        if (chunk.done) break
        if (!chunk.value) continue
        if (output.length + chunk.value.length > RESPONSE_LIMIT) throw new ProviderError('response_limit')
        output += chunk.value
        emit({ type: 'delta', conversationId, turnId, delta: chunk.value })
      }
      if (!output.trim()) throw new ProviderError('provider_incomplete')
      if (this.#providerStatus.provider === 'openai') this.#providerStatus = { provider: 'openai', state: 'available' }
    } catch (error) {
      if (controller.signal.aborted || transportSignal.aborted) {
        status = 'cancelled'
      } else {
        status = 'failed'
        failure = deadline.aborted ? 'timeout'
          : error instanceof ProviderError ? error.code : 'provider_unavailable'
        if (this.#providerStatus.provider === 'openai') this.#providerStatus = { provider: 'openai', state: 'error' }
      }
    } finally {
      controller.abort()
      if (iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
      try {
        this.#memory.finish(conversationId, turnId, output, status, failure)
      } finally {
        this.#active = undefined
        finish.resolve()
      }
    }
    emit({ type: 'finished', conversationId, turnId, status, error: failure })
  }
}
