import type { VoiceReport } from '../shared/voice.ts'
import { sttConsent, ttsConsent, readVoiceTiming, type VoiceTiming } from '../shared/voice.ts'
import { VOICE_REPLY_MAX_TOKENS, VOICE_REPLY_MIN_TOKENS, cloudConsentModes, continuationText, isReplyProfile, MOCK_MODEL, replyProfiles, type ReplyProfile, type CloudState, type Locale, type ProviderStatus, type Settings,
  type TurnError, type TurnEvent, type TurnStatus, type Usage } from '../shared/protocol.ts'
import { permits, type Operation, type Principal } from './access.ts'
import { validLimits, type Reservation, type Settlement } from './billing.ts'
import { buildContext } from './context.ts'
import { CoreError } from './errors.ts'
import type { Memory } from './memory.ts'
import { PublicReply } from './public-reply.ts'
import { persona } from './persona.ts'
import { guardVoiceClaim } from './voice-claims.ts'
import { ProviderError, type ModelRequest } from './providers/model.ts'
import type { CloudRoute, ModelRouter } from './providers/router.ts'
import { currentTariff, maximumCost, MAX_CLOUD_INPUT_TOKENS, outputTokenLimit, usageCost } from './tariffs.ts'

type TurnInput = { conversationId: string; turnId: string; text: string; locale: Locale; cloudConsent?: boolean; continuedFrom?: string; voiceSession?: string; handsFree?: boolean; voiceTiming?: VoiceTiming }
type ActiveTurn = Pick<TurnInput, 'conversationId' | 'turnId'> & {
  userId: string
  controller: AbortController
  finished: Promise<void>
}

const RESPONSE_LIMIT = 256 * 1024
const STREAM_CHUNK = 8 * 1024
const CHECKPOINT_INTERVAL = 1_000
const replyTimeout: Record<ReplyProfile, number> = { short: 90_000, standard: 180_000, detailed: 360_000, deep: 600_000 }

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
  readonly #timeoutMs: number | undefined
  readonly #voiceAvailability?: () => VoiceReport['available']
  #cloud: CloudState
  #active: ActiveTurn | undefined

  constructor(memory: Memory, router: ModelRouter, timeoutMs?: number, voiceAvailability?: () => VoiceReport['available']) {
    this.#memory = memory
    this.#router = router
    this.#timeoutMs = timeoutMs
    this.#voiceAvailability = voiceAvailability
    this.#cloud = router.options().some((option) => option.provider !== 'mock' && option.available) ? 'unchecked' : 'disabled'
  }

  providerStatus(principal: Principal): ProviderStatus {
    check(principal, 'provider:status')
    return { provider: 'mock', state: 'local' }
  }

  settings(principal: Principal): Settings {
    check(principal, 'settings:read')
    return { models: this.#router.options(), cloud: this.#cloud,
      cloudConsentMode: this.#memory.cloudConsentMode(principal.userId),
      replyProfile: this.#memory.replyProfile(principal.userId), billing: this.#memory.billing.report(principal.userId) }
  }

  setLimits(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    if (!validLimits(values)) throw new CoreError('invalid_request')
    this.#memory.billing.setLimits(principal.userId, values)
    return this.settings(principal)
  }

  setReplyProfile(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    if (!isReplyProfile(values.profile)) throw new CoreError('invalid_request')
    this.#memory.setReplyProfile(principal.userId, values.profile)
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

  async #quote(owner: string, route: CloudRoute, request: ModelRequest, group: string | undefined, handsFree: boolean) {
    const now = Date.now()
    const initialTariff = currentTariff(route.id, now)
    if (!initialTariff) throw new CoreError('price_unknown')
    const lowerOutputLimit = outputTokenLimit(initialTariff, MAX_CLOUD_INPUT_TOKENS, request.maxOutputTokens)
    const preliminary = handsFree ? Math.min(lowerOutputLimit, VOICE_REPLY_MIN_TOKENS) : lowerOutputLimit
    this.#memory.billing.check(owner, maximumCost(initialTariff, 0, preliminary), now, group)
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
    let maxOutputTokens = outputTokenLimit(tariff, count, request.maxOutputTokens)
    const minimum = handsFree ? VOICE_REPLY_MIN_TOKENS : 16
    if (maxOutputTokens < minimum) throw new CoreError('invalid_request')
    if (handsFree) {
      const allowances = this.#memory.billing.allowances(owner, openedAt, group)
      const remaining = Math.min(allowances.request, allowances.day, allowances.month)
      const affordable = Math.floor((remaining - maximumCost(tariff, count, 0)) / tariff.output)
      if (affordable < minimum) {
        this.#memory.billing.check(owner, maximumCost(tariff, count, minimum), openedAt, group)
      }
      maxOutputTokens = Math.min(maxOutputTokens, affordable)
    }
    const reservation: Reservation = { model: route.id, tariffVersion: tariff.version,
      maxNanos: maximumCost(tariff, count, maxOutputTokens), openedAt }
    return { tariff, reservation, count, maxOutputTokens }
  }

  async run(
    principal: Principal,
    input: TurnInput,
    transportSignal: AbortSignal,
    emit: (event: TurnEvent) => void | Promise<void>,
  ) {
    check(principal, 'turn:start')
    const { conversationId, turnId, locale, continuedFrom, voiceSession } = input
    if ((input.handsFree || input.voiceTiming !== undefined) && !voiceSession) throw new CoreError('invalid_request')
    const text = continuedFrom ? continuationText[locale] : input.text
    const conversation = this.#memory.find(principal.userId, conversationId)
    if (!conversation) throw new CoreError('not_found')
    if (this.#memory.getTurn(conversationId, turnId)) throw new CoreError('conflict')
    if (this.#active) throw new CoreError('busy')
    const route = this.#route(conversation.model)
    const confirmed = !input.handsFree && input.cloudConsent === true
    if (route.provider !== 'mock') this.#memory.requireCloudConsent(principal.userId, conversationId, confirmed)
    transportSignal.throwIfAborted()

    if (continuedFrom) {
      if (route.provider === 'mock') throw new CoreError('continuation_unavailable')
      this.#memory.requireContinuation(conversationId, continuedFrom)
    }
    if (voiceSession) this.#memory.requireVoiceSession(principal.userId, conversationId, voiceSession)
    const context = buildContext(this.#memory.context(conversationId), text, Boolean(continuedFrom))
    const profile = this.#memory.replyProfile(principal.userId)
    const controller = new AbortController()
    const finish = Promise.withResolvers<void>()
    this.#active = { userId: principal.userId, conversationId, turnId, controller, finished: finish.promise }
    const deadline = AbortSignal.timeout(this.#timeoutMs ?? (route.provider === 'mock' ? 60_000 : replyTimeout[profile]))
    const signal = AbortSignal.any([controller.signal, transportSignal, deadline])
    const voice = this.#memory.voiceSettings(principal.userId)
    const available = this.#voiceAvailability?.()
    const sttAvailable = { mock: true, openai: available?.openai, azure: available?.azureStt, elevenlabs: available?.elevenStt }
    const ttsAvailable = { mock: true, azure: available?.azure, elevenlabs: available?.elevenTts }
    const mode = voiceSession ? input.handsFree ? 'hands-free' : 'voice' : 'text'
    const system = { model: conversation.model, mode,
      stt: voice.enabled && sttConsent(voice) && sttAvailable[voice.stt] ? voice.stt : 'unavailable',
      tts: voice.enabled && ttsConsent(voice) && ttsAvailable[voice.tts] ? voice.tts : 'unavailable',
      voice: voiceSession ? { language: voice.language, sensitivity: voice.sensitivity,
        autoGain: voice.autoGain, noiseSuppression: voice.noiseSuppression, timing: readVoiceTiming(input.voiceTiming) } : undefined,
    } as const
    const instructions = [persona.instructions(locale, system), context.instructions].filter(Boolean).join('\n\n')
    const request: ModelRequest = { messages: context.messages, locale, instructions, signal, maxOutputTokens: input.handsFree ? VOICE_REPLY_MAX_TOKENS : replyProfiles[profile] }
    let output = ''
    const publicText = new PublicReply()
    let voiceOutput = ''
    let lastCheckpoint = Date.now()
    let status: Exclude<TurnStatus, 'running'> = 'completed'
    let failure: TurnError | null = null
    let iterator: AsyncIterator<string> | undefined
    let started = false
    let usage: Usage | undefined
    let settlement: Settlement | undefined
    try {
      const quote = route.provider === 'mock' ? undefined : await this.#quote(principal.userId, route, request, voiceSession, input.handsFree === true)
      signal.throwIfAborted()
      const chargeId = this.#memory.start(principal.userId, conversationId, turnId, text, locale, persona.version, {
        reservation: quote?.reservation, confirmed, continuedFrom, voiceSession,
      })
      started = true
      if (quote) settlement = 'released'
      try {
        emit({ type: 'started', conversationId, turnId })
        signal.throwIfAborted()
        if (quote) settlement = 'unconfirmed'
        const generation = quote ? { ...request, maxOutputTokens: quote.maxOutputTokens } : request
        const stream = route.client.stream(generation, chargeId ? {
          clientRequestId: chargeId,
          onRequestId: (id) => this.#memory.billing.noteRequest(chargeId, id),
          onUsage: (reported) => { usage = reported },
        } : undefined)[Symbol.asyncIterator]()
        iterator = stream
        for (;;) {
          const chunk = await withAbort(() => stream.next(), signal)
          signal.throwIfAborted()
          const safeText = chunk.done ? publicText.finish() : publicText.push(chunk.value)
          if (!safeText) {
            if (chunk.done) break
            continue
          }
          // Voice already waits for the complete batch reply before synthesis.
          // Withhold partial claims until they can be evaluated across chunk boundaries.
          if (input.handsFree) {
            const space = RESPONSE_LIMIT - voiceOutput.length
            voiceOutput += safeText.slice(0, space)
            if (safeText.length > space) throw new ProviderError('response_limit')
            if (chunk.done) break
            continue
          }
          const available = RESPONSE_LIMIT - output.length
          const visible = safeText.slice(0, available)
          for (let offset = 0; offset < visible.length; offset += STREAM_CHUNK) {
            const delta = visible.slice(offset, offset + STREAM_CHUNK)
            output += delta
            const drained = emit({ type: 'delta', conversationId, turnId, delta })
            if (drained) await withAbort(() => drained, signal)
            signal.throwIfAborted()
          }
          const now = Date.now()
          if (now - lastCheckpoint >= CHECKPOINT_INTERVAL) {
            this.#memory.checkpoint(conversationId, turnId, output)
            lastCheckpoint = now
          }
          if (visible.length < safeText.length) throw new ProviderError('response_limit')
          if (chunk.done) break
        }
        if (input.handsFree) {
          output = guardVoiceClaim(voiceOutput, locale)
          if (output.trim()) {
            for (let offset = 0; offset < output.length; offset += STREAM_CHUNK) {
              const drained = emit({ type: 'delta', conversationId, turnId, delta: output.slice(offset, offset + STREAM_CHUNK) })
              if (drained) await withAbort(() => drained, signal)
              signal.throwIfAborted()
            }
          }
        }
        if (!output.trim()) throw new ProviderError('provider_incomplete')
        if (quote) this.#cloud = 'available'
      } catch (error) {
        if (input.handsFree && !output) output = guardVoiceClaim(voiceOutput + publicText.finish(), locale).slice(0, RESPONSE_LIMIT)
        if (quote && error instanceof ProviderError && error.rejected) settlement = 'released'
        if (controller.signal.aborted) {
          status = 'cancelled'
        } else {
          status = 'failed'
          failure = transportSignal.aborted ? 'provider_connection' : deadline.aborted ? 'timeout'
            : error instanceof ProviderError ? error.code : 'provider_unavailable'
          if (quote) this.#cloud = failure === 'output_token_limit' || failure === 'provider_filtered'
            || failure === 'provider_message_limit' || failure === 'provider_incomplete' ? 'available' : 'error'
        }
      } finally {
        if (quote && usage) {
          const costNanos = usageCost(quote.tariff, usage, quote.count, quote.maxOutputTokens)
          if (costNanos !== undefined) settlement = { costNanos, usage }
        }
      }
    } catch (error) {
      if (deadline.aborted && !(error instanceof CoreError)) throw new CoreError('timeout')
      throw error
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
