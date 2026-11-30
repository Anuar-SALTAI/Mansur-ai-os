import { cloudConsentModes, MOCK_MODEL, type CloudState, type Locale, type ProviderStatus, type Settings,
  type TurnError, type TurnEvent, type TurnStatus, type Usage } from '../shared/protocol.ts'
import { permits, type Operation, type Principal } from './access.ts'
import { validLimits, type Reservation, type Settlement } from './billing.ts'
import { CoreError } from './errors.ts'
import type { Memory } from './memory.ts'
import { persona } from './persona.ts'
import { ProviderError, type ModelMessage, type ModelRequest } from './providers/model.ts'
import type { CloudRoute, ModelRouter } from './providers/router.ts'
import { currentTariff, maximumCost, MAX_CLOUD_INPUT_TOKENS, usageCost } from './tariffs.ts'

type TurnInput = { conversationId: string; turnId: string; text: string; locale: Locale; cloudConsent?: boolean }
type ActiveTurn = Pick<TurnInput, 'conversationId' | 'turnId'> & {
  userId: string
  controller: AbortController
  finished: Promise<void>
}

const RESPONSE_LIMIT = 16_000
const CONTEXT_LIMIT = 24_000

async function withAbort<T>(work: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  let abort: () => void = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([work(), cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function check(principal: Principal, operation: Operation) {
  if (!permits(principal, operation)) throw new CoreError('forbidden')
}

export class MansurCore {
  readonly #memory: Memory
  readonly #router: ModelRouter
  readonly #timeoutMs: number
  #cloud: CloudState
  #active: ActiveTurn | undefined

  constructor(memory: Memory, router: ModelRouter, timeoutMs = 60_000) {
    this.#memory = memory
    this.#router = router
    this.#timeoutMs = timeoutMs
    this.#cloud = router.options().some((option) => option.provider !== 'mock' && option.available) ? 'unchecked' : 'disabled'
  }

  providerStatus(principal: Principal): ProviderStatus {
    check(principal, 'provider:status')
    return { provider: 'mock', state: 'local' }
  }

  settings(principal: Principal): Settings {
    check(principal, 'settings:read')
    return { models: this.#router.options(), cloud: this.#cloud,
      cloudConsentMode: this.#memory.cloudConsentMode(principal.userId), billing: this.#memory.billing.report(principal.userId) }
  }

  setLimits(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    if (!validLimits(values)) throw new CoreError('invalid_request')
    this.#memory.billing.setLimits(principal.userId, values)
    return this.settings(principal)
  }

  setCloudConsentMode(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    const mode = cloudConsentModes.find((option) => option === values.mode)
    if (!mode) throw new CoreError('invalid_request')
    if (mode === 'always' && values.confirmed !== true) throw new CoreError('cloud_consent')
    this.#memory.setCloudConsentMode(principal.userId, mode)
    return this.settings(principal)
  }

  conversationCloudConsent(principal: Principal, id: string) {
    check(principal, 'conversation:read')
    const conversation = this.#memory.find(principal.userId, id)
    if (!conversation || conversation.model === MOCK_MODEL) throw new CoreError('not_found')
    return { cloudTextAllowed: conversation.cloudTextAllowed }
  }

  setConversationCloudConsent(principal: Principal, id: string, allowed: boolean) {
    check(principal, 'conversation:consent')
    return this.#memory.setConversationCloudConsent(principal.userId, id, allowed)
  }

  reconcile(principal: Principal, id: string, costNanos: number) {
    check(principal, 'billing:reconcile')
    this.#memory.billing.reconcile(principal.userId, id, costNanos)
    return this.settings(principal)
  }

  #route(model: string) {
    const route = this.#router.get(model)
    if (!route) throw new CoreError('model_not_allowed')
    if (route.provider === 'mock') return route
    if (!route.client) throw new CoreError('cloud_disabled')
    return { ...route, client: route.client }
  }

  list(principal: Principal, before?: string) {
    check(principal, 'conversation:list')
    if (before && !this.#memory.find(principal.userId, before)) throw new CoreError('not_found')
    return this.#memory.list(principal.userId, before)
  }

  create(principal: Principal, model: string = MOCK_MODEL, consent = false) {
    check(principal, 'conversation:create')
    const route = this.#route(model)
    if (route.provider !== 'mock' && !consent) throw new CoreError('cloud_consent')
    return this.#memory.create(principal.userId, model)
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

  async #quote(owner: string, route: CloudRoute, request: ModelRequest) {
    const now = Date.now()
    const initialTariff = currentTariff(route.id, now)
    if (!initialTariff) throw new CoreError('price_unknown')
    this.#memory.billing.check(owner, maximumCost(initialTariff, 0), now)
    let count: number
    try {
      const client = route.client
      if (!client) throw new CoreError('cloud_disabled')
      count = await withAbort(() => client.countInput(request), request.signal)
    } catch (error) {
      if (error instanceof CoreError) throw error
      if (!request.signal.aborted) this.#cloud = 'error'
      throw new CoreError(error instanceof ProviderError ? error.code : request.signal.aborted ? 'timeout' : 'provider_unavailable')
    }
    request.signal.throwIfAborted()
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_CLOUD_INPUT_TOKENS) {
      throw new CoreError('invalid_request')
    }
    const openedAt = Date.now()
    const tariff = currentTariff(route.id, openedAt)
    if (!tariff) throw new CoreError('price_unknown')
    const reservation: Reservation = { model: route.id, tariffVersion: tariff.version,
      maxNanos: maximumCost(tariff, count), openedAt }
    return { tariff, reservation }
  }

  async run(
    principal: Principal,
    input: TurnInput,
    transportSignal: AbortSignal,
    emit: (event: TurnEvent) => void,
  ) {
    check(principal, 'turn:start')
    const { conversationId, turnId, text, locale } = input
    const conversation = this.#memory.find(principal.userId, conversationId)
    if (!conversation) throw new CoreError('not_found')
    if (this.#memory.getTurn(conversationId, turnId)) throw new CoreError('conflict')
    if (this.#active) throw new CoreError('busy')
    const route = this.#route(conversation.model)
    const confirmed = input.cloudConsent === true
    if (route.provider !== 'mock') this.#memory.requireCloudConsent(principal.userId, conversationId, confirmed)
    transportSignal.throwIfAborted()

    const messages: ModelMessage[] = [{ role: 'user', content: text }]
    let budget = CONTEXT_LIMIT - text.length
    for (const pair of this.#memory.context(conversationId)) {
      budget -= pair.input.length + pair.output.length
      if (budget < 0) break
      messages.unshift({ role: 'user', content: pair.input }, { role: 'assistant', content: pair.output })
    }

    const controller = new AbortController()
    const finish = Promise.withResolvers<void>()
    this.#active = { userId: principal.userId, conversationId, turnId, controller, finished: finish.promise }
    const deadline = AbortSignal.timeout(this.#timeoutMs)
    const signal = AbortSignal.any([controller.signal, transportSignal, deadline])
    const request: ModelRequest = { messages, locale, instructions: persona.instructions(locale), signal }
    let output = ''
    let status: Exclude<TurnStatus, 'running'> = 'completed'
    let failure: TurnError | null = null
    let iterator: AsyncIterator<string> | undefined
    let started = false
    let usage: Usage | undefined
    let settlement: Settlement | undefined
    try {
      const quote = route.provider === 'mock' ? undefined : await this.#quote(principal.userId, route, request)
      signal.throwIfAborted()
      const chargeId = this.#memory.start(principal.userId, conversationId, turnId, text, locale, persona.version, quote?.reservation, confirmed)
      started = true
      if (quote) settlement = 'released'
      try {
        emit({ type: 'started', conversationId, turnId })
        signal.throwIfAborted()
        if (quote) settlement = 'unconfirmed'
        const stream = route.client.stream(request, chargeId ? {
          clientRequestId: chargeId,
          onRequestId: (id) => this.#memory.billing.noteRequest(chargeId, id),
          onUsage: (reported) => { usage = reported },
        } : undefined)[Symbol.asyncIterator]()
        iterator = stream
        for (;;) {
          const chunk = await withAbort(() => stream.next(), signal)
          signal.throwIfAborted()
          if (chunk.done) break
          if (!chunk.value) continue
          if (output.length + chunk.value.length > RESPONSE_LIMIT) throw new ProviderError('response_limit')
          output += chunk.value
          emit({ type: 'delta', conversationId, turnId, delta: chunk.value })
        }
        if (!output.trim()) throw new ProviderError('provider_incomplete')
        if (quote) this.#cloud = 'available'
      } catch (error) {
        if (quote && error instanceof ProviderError && error.rejected) settlement = 'released'
        if (controller.signal.aborted || transportSignal.aborted) {
          status = 'cancelled'
        } else {
          status = 'failed'
          failure = deadline.aborted ? 'timeout'
            : error instanceof ProviderError ? error.code : 'provider_unavailable'
          if (quote) this.#cloud = 'error'
        }
      } finally {
        if (quote && usage) {
          const costNanos = usageCost(quote.tariff, usage)
          if (costNanos !== undefined) settlement = { costNanos, usage }
        }
      }
    } finally {
      controller.abort()
      if (iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
      try {
        if (started) this.#memory.finish(conversationId, turnId, output, status, failure, settlement)
      } finally {
        this.#active = undefined
        finish.resolve()
      }
    }
    emit({ type: 'finished', conversationId, turnId, status, error: failure })
  }
}
