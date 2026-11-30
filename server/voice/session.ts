import type { Locale } from '../../shared/protocol.ts'
import { MAX_MESSAGE } from '../../shared/protocol.ts'
import { maleVoices, type Transcribed, type VoiceReport, type VoiceSettings, type VoiceStage } from '../../shared/voice.ts'
import { permits, type Principal } from '../access.ts'
import type { Reservation, Settlement } from '../billing.ts'
import { CoreError } from '../errors.ts'
import type { Memory } from '../memory.ts'
import { duration } from './audio.ts'
import { MockVoiceProvider, VoiceProviderError, type SpeechToTextProvider, type TextToSpeechProvider } from './providers.ts'
import { openaiNanosPerSecond, voiceReservation } from './tariffs.ts'
import { escapeXml, spokenText } from './text.ts'

export interface VoiceBilling {
  beginVoiceOperation(owner: string, conversation: string, id: string, stage: VoiceStage,
    cloud: boolean, automaticFor: string | null, reservation?: Reservation): void
  finishVoiceOperation(owner: string, conversation: string, id: string, state: 'ready' | 'done' | 'failed', settlement?: Settlement): void
}
type VoiceStore = Pick<Memory, 'voiceSettings' | 'setVoiceSettings' | 'voiceReply' | 'billing'> & VoiceBilling

const preview = {
  kk: 'Сәлеметсіз бе. Мен Мансұрмын. Бүгін бір желтоқсан. Сынақ сомасы 1 250 теңге.',
  ru: 'Здравствуйте. Я Мансур. Сегодня первое декабря. Пробная сумма составляет 1250 рублей.',
}

function voiceSettings(body: Record<string, unknown>): VoiceSettings {
  const { enabled, device, language, stt, tts, voice, autoplay, speed, volume, audioConsent, synthesisConsent } = body
  if (typeof enabled !== 'boolean' || typeof device !== 'string' || device.length > 256 ||
      (language !== 'auto' && language !== 'kk' && language !== 'ru') ||
      (stt !== 'mock' && stt !== 'openai') || (tts !== 'mock' && tts !== 'azure') ||
      (voice !== 'auto' && !maleVoices.some((name) => name === voice)) || typeof autoplay !== 'boolean' ||
      typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.75 || speed > 1.5 ||
      typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1 ||
      typeof audioConsent !== 'boolean' || typeof synthesisConsent !== 'boolean') {
    throw new CoreError('invalid_request')
  }
  return { enabled, device, language, stt, tts, voice: voice as VoiceSettings['voice'], autoplay, speed, volume,
    audioConsent, synthesisConsent }
}

export class VoiceSessionManager {
  readonly #store: VoiceStore
  readonly #mock = new MockVoiceProvider()
  readonly #stt?: SpeechToTextProvider
  readonly #tts?: { provider: TextToSpeechProvider; nanosPerCharacter: number }
  #active: { owner: string; controller: AbortController; finished: Promise<void> } | undefined

  constructor(store: VoiceStore, providers: {
    stt?: SpeechToTextProvider; tts?: { provider: TextToSpeechProvider; nanosPerCharacter: number }
  } = {}) {
    this.#store = store
    this.#stt = providers.stt
    this.#tts = providers.tts
  }

  #owner(principal: Principal) {
    if (!permits(principal, 'voice:manage')) throw new CoreError('forbidden')
    return principal.userId
  }

  report(principal: Principal): VoiceReport {
    const owner = this.#owner(principal)
    return { settings: this.#store.voiceSettings(owner), available: { openai: Boolean(this.#stt), azure: Boolean(this.#tts) },
      costs: this.#store.billing.voiceCosts(owner) }
  }

  update(principal: Principal, body: Record<string, unknown>) {
    const owner = this.#owner(principal)
    const previous = this.#store.voiceSettings(owner)
    const settings = voiceSettings(body)
    this.#store.setVoiceSettings(owner, settings)
    if (this.#active?.owner === owner && (!settings.enabled || (previous.audioConsent && !settings.audioConsent)
      || (previous.synthesisConsent && !settings.synthesisConsent) || previous.stt !== settings.stt || previous.tts !== settings.tts)) {
      this.#active.controller.abort()
    }
    return this.report(principal)
  }

  async stop() {
    const active = this.#active
    active?.controller.abort()
    await active?.finished
  }

  #enabled(owner: string) {
    const settings = this.#store.voiceSettings(owner)
    if (!settings.enabled) throw new CoreError('voice_disabled')
    return settings
  }

  async #operate<T>(owner: string, conversation: string, id: string, stage: VoiceStage, automatic: string | null,
    reservation: Reservation | undefined, disconnect: AbortSignal,
    run: (signal: AbortSignal) => Promise<{ result: T; costNanos?: number }>): Promise<T> {
    if (this.#active) throw new CoreError('busy')
    if (disconnect.aborted) throw new CoreError('connection_lost')
    this.#store.beginVoiceOperation(owner, conversation, id, stage, Boolean(reservation), automatic, reservation)
    const controller = new AbortController()
    const finished = Promise.withResolvers<void>()
    this.#active = { owner, controller, finished: finished.promise }
    const timeout = AbortSignal.timeout(45_000)
    const signal = AbortSignal.any([disconnect, controller.signal, timeout])
    let settlement: Settlement | undefined = reservation ? 'unconfirmed' : undefined
    let state: 'ready' | 'done' | 'failed' = 'failed'
    try {
      const { result, costNanos } = await run(signal)
      signal.throwIfAborted()
      if (reservation && costNanos !== undefined && costNanos <= reservation.maxNanos) settlement = { costNanos }
      state = stage === 'stt' ? 'ready' : 'done'
      return result
    } catch (error) {
      if (reservation && error instanceof VoiceProviderError && error.rejected) settlement = 'released'
      if (timeout.aborted) throw new CoreError('timeout')
      if (controller.signal.aborted) throw new CoreError('voice_consent')
      if (disconnect.aborted) throw new CoreError('connection_lost')
      throw error instanceof CoreError ? error : new CoreError('provider_unavailable')
    } finally {
      try {
        this.#store.finishVoiceOperation(owner, conversation, id, state, settlement)
      } finally {
        this.#active = undefined
        finished.resolve()
      }
    }
  }

  async transcribe(principal: Principal, conversation: string, id: string, audio: Buffer, disconnect: AbortSignal) {
    const owner = this.#owner(principal)
    try {
      const settings = this.#enabled(owner)
      const seconds = duration(audio)
      const provider = settings.stt === 'mock' ? this.#mock : this.#stt
      if (!provider) throw new CoreError('voice_disabled')
      const ceiling = Math.ceil(seconds)
      const reservation = settings.stt === 'openai'
        ? voiceReservation('stt', id, ceiling * openaiNanosPerSecond, 'openai-gpt-transcribe-2026-12-01') : undefined
      return await this.#operate(owner, conversation, id, 'stt', null, reservation, disconnect, async (signal) => {
        const { text, languages, billedSeconds } = await provider.transcribe(audio, settings.language, signal)
        const clean = text.trim()
        if (!clean) throw new CoreError('voice_empty')
        if (clean.length > MAX_MESSAGE || clean.includes('\u0000')) throw new CoreError('voice_length')
        const result: Transcribed = { session: id, text: clean, languages }
        const costNanos = billedSeconds !== undefined && Number.isFinite(billedSeconds) && billedSeconds > 0
          ? Math.ceil(billedSeconds * openaiNanosPerSecond) : undefined
        return { result, costNanos }
      })
    } finally {
      audio.fill(0)
    }
  }

  speak(principal: Principal, id: string, target: { conversation: string; turn: string; automatic: boolean } | undefined,
    locale: Locale, disconnect: AbortSignal) {
    const owner = this.#owner(principal)
    const settings = this.#enabled(owner)
    const reply = target ? this.#store.voiceReply(owner, target.conversation, target.turn) : undefined
    const inferred = reply && /[ӘәҒғҚқҢңӨөҰұҮүҺһІі]/u.test(reply.output) ? 'kk' : reply?.locale ?? locale
    const lang = settings.voice === maleVoices[0] ? 'kk' : settings.voice === maleVoices[1] ? 'ru'
      : settings.language === 'auto' ? inferred : settings.language
    const voice = lang === 'kk' ? maleVoices[0] : maleVoices[1]
    const text = reply ? spokenText(reply.output, lang) : preview[lang]
    if (!text) throw new CoreError('voice_empty')
    if (text.length > 6_000) throw new CoreError('voice_length')
    const azure = settings.tts === 'azure' ? this.#tts : undefined
    if (settings.tts === 'azure' && !azure) throw new CoreError('voice_disabled')
    const provider = azure?.provider ?? this.#mock
    const maxNanos = azure ? escapeXml(text).length * azure.nanosPerCharacter : undefined
    const reservation = maxNanos === undefined ? undefined
      : voiceReservation('tts', reply?.groupId ?? target?.turn ?? id, maxNanos, `azure-neural-2026-12-01-${azure?.nanosPerCharacter}`)
    return this.#operate(owner, target?.conversation ?? 'preview', id, 'tts', target?.automatic ? target.turn : null,
      reservation, disconnect, async (signal) => ({ result: await provider.speak(text, voice, signal), costNanos: maxNanos }))
  }
}
