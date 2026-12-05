import type { Locale } from '../../shared/protocol.ts'
import { MAX_MESSAGE } from '../../shared/protocol.ts'
import { maleVoices, speechSensitivities, sttConsent, ttsConsent, type Transcribed, type VoiceReport, type VoiceSettings, type VoiceStage } from '../../shared/voice.ts'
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
  finishVoiceOperation(owner: string, conversation: string, id: string, state: 'ready' | 'done' | 'failed', settlement?: Settlement, transcript?: string): void
}
type VoiceStore = Pick<Memory, 'voiceSettings' | 'setVoiceSettings' | 'voiceReply' | 'billing'> & VoiceBilling

const preview = {
  kk: 'Сәлеметсіз бе. Мен Мансұрмын. Бүгін бір желтоқсан. Сынақ сомасы 1 250 теңге.',
  ru: 'Здравствуйте. Я Мансур. Сегодня первое декабря. Пробная сумма составляет 1250 рублей.',
}

function voiceSettings(body: Record<string, unknown>, prior: VoiceSettings): VoiceSettings {
  const { enabled, device, language, stt, tts, voice, autoplay, speed, volume, audioConsent, synthesisConsent,
    azureAudioConsent = false, elevenAudioConsent = false, elevenSynthesisConsent = false,
    autoGain = prior.autoGain, noiseSuppression = prior.noiseSuppression } = body
  const sensitivity = body.sensitivity === undefined ? prior.sensitivity : speechSensitivities.find((value) => value === body.sensitivity)
  if (typeof enabled !== 'boolean' || typeof autoGain !== 'boolean' || typeof noiseSuppression !== 'boolean' || typeof device !== 'string' || device.length > 256 ||
      (language !== 'auto' && language !== 'kk' && language !== 'ru') ||
      (stt !== 'mock' && stt !== 'openai' && stt !== 'azure' && stt !== 'elevenlabs') ||
      (tts !== 'mock' && tts !== 'azure' && tts !== 'elevenlabs') || (stt === 'azure' && language === 'auto') ||
      (voice !== 'auto' && !maleVoices.some((name) => name === voice)) || typeof autoplay !== 'boolean' || !sensitivity ||
      typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.75 || speed > 1.5 ||
      typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1 ||
      typeof audioConsent !== 'boolean' || typeof synthesisConsent !== 'boolean' || typeof azureAudioConsent !== 'boolean' ||
      typeof elevenAudioConsent !== 'boolean' || typeof elevenSynthesisConsent !== 'boolean') {
    throw new CoreError('invalid_request')
  }
  return { enabled, device, language, stt, tts, voice: voice as VoiceSettings['voice'], autoplay, sensitivity, speed, volume, autoGain, noiseSuppression,
    audioConsent, synthesisConsent, azureAudioConsent, elevenAudioConsent, elevenSynthesisConsent }
}

export class VoiceSessionManager {
  readonly #store: VoiceStore
  readonly #mock = new MockVoiceProvider()
  readonly #stt?: SpeechToTextProvider
  readonly #tts?: { provider: TextToSpeechProvider; nanosPerCharacter: number }
  readonly #azureStt?: { provider: SpeechToTextProvider; nanosPerSecond: number }
  readonly #elevenStt?: { provider: SpeechToTextProvider; nanosPerSecond: number }
  readonly #elevenTts?: { provider: TextToSpeechProvider; nanosPerCharacter: number }
  #active: { owner: string; controller: AbortController; finished: Promise<void> } | undefined

  constructor(store: VoiceStore, providers: {
    stt?: SpeechToTextProvider; tts?: { provider: TextToSpeechProvider; nanosPerCharacter: number }
    azureStt?: { provider: SpeechToTextProvider; nanosPerSecond: number }
    elevenStt?: { provider: SpeechToTextProvider; nanosPerSecond: number }
    elevenTts?: { provider: TextToSpeechProvider; nanosPerCharacter: number }
  } = {}) {
    this.#store = store
    this.#stt = providers.stt
    this.#tts = providers.tts
    this.#azureStt = providers.azureStt
    this.#elevenStt = providers.elevenStt
    this.#elevenTts = providers.elevenTts
  }

  #owner(principal: Principal) {
    if (!permits(principal, 'voice:manage')) throw new CoreError('forbidden')
    return principal.userId
  }

  availability(): VoiceReport['available'] {
    return { openai: Boolean(this.#stt), azure: Boolean(this.#tts), azureStt: Boolean(this.#azureStt),
      elevenStt: Boolean(this.#elevenStt), elevenTts: Boolean(this.#elevenTts) }
  }

  report(principal: Principal): VoiceReport {
    const owner = this.#owner(principal)
    return { settings: this.#store.voiceSettings(owner), available: this.availability(),
      costs: this.#store.billing.voiceCosts(owner) }
  }

  update(principal: Principal, body: Record<string, unknown>) {
    const owner = this.#owner(principal)
    const previous = this.#store.voiceSettings(owner)
    const settings = voiceSettings(body, previous)
    this.#store.setVoiceSettings(owner, settings)
    if (this.#active?.owner === owner && (!settings.enabled || (sttConsent(previous) && !sttConsent(settings))
      || (ttsConsent(previous) && !ttsConsent(settings)) || previous.stt !== settings.stt || previous.tts !== settings.tts)) {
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
    run: (signal: AbortSignal) => Promise<({ result: T } | { error: CoreError }) & { costNanos?: number; transcript?: string }>): Promise<T> {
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
    let transcript: string | undefined
    try {
      const outcome = await run(signal)
      const { costNanos } = outcome
      signal.throwIfAborted()
      if (reservation && costNanos !== undefined && costNanos <= reservation.maxNanos) settlement = { costNanos }
      if ('error' in outcome) throw outcome.error
      transcript = outcome.transcript
      state = stage === 'stt' ? 'ready' : 'done'
      return outcome.result
    } catch (error) {
      if (reservation && error instanceof VoiceProviderError && error.rejected) settlement = 'released'
      if (timeout.aborted) throw new CoreError('timeout')
      if (controller.signal.aborted) throw new CoreError('voice_consent')
      if (disconnect.aborted) throw new CoreError('connection_lost')
      throw error instanceof CoreError ? error : new CoreError('provider_unavailable')
    } finally {
      try {
        this.#store.finishVoiceOperation(owner, conversation, id, state, settlement, transcript)
      } finally {
        this.#active = undefined
        finished.resolve()
      }
    }
  }

  async transcribe(principal: Principal, conversation: string, id: string, audio: Buffer, disconnect: AbortSignal) {
    const owner = this.#owner(principal)
    if (principal.channel !== 'local-web') disconnect = AbortSignal.any([disconnect, principal.signal])
    try {
      const settings = this.#enabled(owner)
      const seconds = duration(audio)
      const extra = settings.stt === 'azure' ? this.#azureStt : settings.stt === 'elevenlabs' ? this.#elevenStt : undefined
      const provider = settings.stt === 'mock' ? this.#mock : settings.stt === 'openai' ? this.#stt : extra?.provider
      if (!provider) throw new CoreError('voice_disabled')
      const ceiling = Math.ceil(seconds)
      const rate = settings.stt === 'openai' ? openaiNanosPerSecond : extra?.nanosPerSecond
      const model = settings.stt === 'azure' ? 'azure-stt-eastus' : settings.stt === 'elevenlabs' ? 'scribe_v3' : 'gpt-transcribe'
      const reservation = rate === undefined ? undefined
        : voiceReservation('stt', id, ceiling * rate, extra ? `estimated-${model}-${rate}` : 'openai-gpt-transcribe-2026-12-01', model)
      return await this.#operate<Transcribed>(owner, conversation, id, 'stt', null, reservation, disconnect, async (signal) => {
        const { text, languages, billedSeconds } = await provider.transcribe(audio, settings.language, signal)
        const clean = text.trim()
        const costNanos = extra ? reservation?.maxNanos : billedSeconds !== undefined && Number.isFinite(billedSeconds) && billedSeconds > 0
          ? Math.ceil(billedSeconds * openaiNanosPerSecond) : undefined
        if (!clean) return { error: new CoreError('voice_empty'), costNanos }
        if (text.length > MAX_MESSAGE || clean.includes('\u0000')) return { error: new CoreError('voice_length'), costNanos }
        return { result: { session: id, text: clean, languages }, costNanos, transcript: text }
      })
    } finally {
      audio.fill(0)
    }
  }

  speak(principal: Principal, id: string, target: { conversation: string; turn: string; automatic: boolean } | undefined,
    locale: Locale, disconnect: AbortSignal) {
    const owner = this.#owner(principal)
    if (principal.channel !== 'local-web') disconnect = AbortSignal.any([disconnect, principal.signal])
    const settings = this.#enabled(owner)
    const reply = target ? this.#store.voiceReply(owner, target.conversation, target.turn) : undefined
    const inferred = reply && /[ӘәҒғҚқҢңӨөҰұҮүҺһІі]/u.test(reply.output) ? 'kk' : reply?.locale ?? locale
    const lang = settings.voice === maleVoices[0] ? 'kk' : settings.voice === maleVoices[1] ? 'ru'
      : settings.language === 'auto' ? inferred : settings.language
    const voice = lang === 'kk' ? maleVoices[0] : maleVoices[1]
    const text = reply ? spokenText(reply.output, lang) : preview[lang]
    if (!text) throw new CoreError('voice_empty')
    if (text.length > 6_000) throw new CoreError('voice_length')
    const cloud = settings.tts === 'azure' ? this.#tts : settings.tts === 'elevenlabs' ? this.#elevenTts : undefined
    if (settings.tts !== 'mock' && !cloud) throw new CoreError('voice_disabled')
    const provider = cloud?.provider ?? this.#mock
    const model = settings.tts === 'elevenlabs' ? 'eleven_v4' : 'azure-neural-eastus'
    const maxNanos = cloud ? (settings.tts === 'azure' ? escapeXml(text).length : text.length) * cloud.nanosPerCharacter : undefined
    const reservation = maxNanos === undefined ? undefined
      : voiceReservation('tts', reply?.groupId ?? target?.turn ?? id, maxNanos, `estimated-${model}-${cloud?.nanosPerCharacter}`, model)
    return this.#operate(owner, target?.conversation ?? 'preview', id, 'tts', target?.automatic ? target.turn : null,
      reservation, disconnect, async (signal) => ({ result: await provider.speak(text, voice, signal), costNanos: maxNanos }))
  }
}
