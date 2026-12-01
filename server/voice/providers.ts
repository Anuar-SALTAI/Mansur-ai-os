import OpenAI, { toFile } from 'openai'
import type { Locale } from '../../shared/protocol.ts'
import { pcmWave, SAMPLE_RATE, type MaleVoice, type VoiceLanguage } from '../../shared/voice.ts'
import { CoreError } from '../errors.ts'
import { escapeXml } from './text.ts'
import { azureRegion } from './tariffs.ts'

export type Transcription = { text: string; languages: Locale[]; billedSeconds?: number }
export type SpeechAudio = { audio: Buffer; type: 'audio/wav' | 'audio/mpeg' }

export interface SpeechToTextProvider {
  transcribe(wav: Buffer, language: VoiceLanguage, signal: AbortSignal): Promise<Transcription>
}
export interface TextToSpeechProvider {
  speak(text: string, voice: MaleVoice, signal: AbortSignal): Promise<SpeechAudio>
}
export class VoiceProviderError extends CoreError {
  readonly rejected: boolean
  constructor(code: ConstructorParameters<typeof CoreError>[0], rejected = false) {
    super(code)
    this.rejected = rejected
  }
}

export class OpenAITranscription implements SpeechToTextProvider {
  readonly #client: OpenAI
  constructor(key: string, transport: typeof fetch = globalThis.fetch) {
    this.#client = new OpenAI({
      apiKey: key, baseURL: 'https://api.openai.com/v1', organization: null, project: null, logLevel: 'off', maxRetries: 0,
      fetch: (url, init) => transport(url, { ...init, redirect: 'error' }),
    })
  }
  async transcribe(wav: Buffer, language: VoiceLanguage, signal: AbortSignal) {
    try {
      const file = await toFile(wav, 'speech.wav', { type: 'audio/wav' })
      const result = await this.#client.audio.transcriptions.create({
        file, model: 'gpt-transcribe', response_format: 'json',
        ...(language === 'auto' ? { languages: ['kk', 'ru'] } : { language }),
      }, { signal })
      return {
        text: result.text,
        languages: result.languages?.map(({ code }) => code).filter((code): code is Locale => code === 'kk' || code === 'ru')
          ?? (language === 'auto' ? [] : [language]),
        billedSeconds: result.usage?.type === 'duration' ? result.usage.seconds : undefined,
      }
    } catch (error) {
      if (error instanceof OpenAI.APIError) {
        if (error.status === 404 || ([400, 403].includes(error.status ?? 0) && error.code === 'model_not_found')) {
          throw new VoiceProviderError('provider_model', true)
        }
        if (error.status === 401 || error.status === 403) throw new VoiceProviderError('provider_auth', true)
        if (error.status === 429) {
          throw new VoiceProviderError(error.code === 'insufficient_quota' ? 'provider_quota' : 'provider_rate_limit', true)
        }
      }
      if (error instanceof OpenAI.APIConnectionTimeoutError) throw new VoiceProviderError('timeout')
      if (error instanceof OpenAI.APIConnectionError) throw new VoiceProviderError('provider_connection')
      throw new VoiceProviderError('provider_unavailable')
    }
  }
}

export class AzureSpeech implements TextToSpeechProvider {
  readonly #key: string
  readonly #transport: typeof fetch
  constructor(key: string, transport: typeof fetch = globalThis.fetch) {
    this.#key = key
    this.#transport = transport
  }
  async speak(text: string, voice: MaleVoice, signal: AbortSignal) {
    const locale = voice.slice(0, 5)
    const body = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${locale}"><voice name="${voice}">${escapeXml(text)}</voice></speak>`
    let response: Response
    try {
      response = await this.#transport(`https://${azureRegion}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: 'POST', signal, redirect: 'error', body,
        headers: { 'Ocp-Apim-Subscription-Key': this.#key, 'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'MANSUR-VOICE' },
      })
    } catch {
      throw new VoiceProviderError('provider_connection')
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 401 || response.status === 403) throw new VoiceProviderError('provider_auth', true)
      if (response.status === 429) throw new VoiceProviderError('provider_rate_limit', true)
      throw new VoiceProviderError('provider_unavailable')
    }
    const chunks: Uint8Array[] = []
    let bytes = 0
    const reader = response.body.getReader()
    try {
      for (;;) {
        signal.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        bytes += part.value.byteLength
        if (bytes > 4 * 1024 * 1024) throw new VoiceProviderError('voice_audio')
        chunks.push(part.value)
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    if (!bytes) throw new VoiceProviderError('voice_audio')
    return { audio: Buffer.concat(chunks, bytes), type: 'audio/mpeg' as const }
  }
}

export class MockVoiceProvider implements SpeechToTextProvider, TextToSpeechProvider {
  async transcribe(_wav: Buffer, language: VoiceLanguage, signal: AbortSignal): Promise<Transcription> {
    signal.throwIfAborted()
    if (language === 'ru') return { text: 'Тестовая расшифровка в локальном режиме.', languages: ['ru'] }
    if (language === 'kk') return { text: 'Жергілікті режимдегі сынақ мәтіні.', languages: ['kk'] }
    return { text: 'Сәлем, Мансұр! Это тестовая расшифровка.', languages: ['kk', 'ru'] }
  }
  async speak(_text: string, _voice: MaleVoice, signal: AbortSignal): Promise<SpeechAudio> {
    signal.throwIfAborted()
    const samples = Int16Array.from({ length: 2 * SAMPLE_RATE }, (_, index) => {
      const envelope = Math.sin(Math.PI * index / (2 * SAMPLE_RATE))
      return Math.floor(Math.sin(index * Math.PI * 2 * 330 / SAMPLE_RATE) * 2_000 * envelope)
    })
    return { audio: Buffer.from(pcmWave(samples)), type: 'audio/wav' }
  }
}
