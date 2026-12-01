import type { Locale } from '../../shared/protocol.ts'
import type { MaleVoice, VoiceLanguage } from '../../shared/voice.ts'
import { VoiceProviderError, type SpeechToTextProvider, type TextToSpeechProvider } from './providers.ts'

const endpoint = 'https://api.elevenlabs.io/v1'
export const elevenSttModel = 'scribe_v3'
export const elevenTtsModel = 'eleven_v4'

// Transport only. Runtime wiring must separately authorize this provider and
// reserve credits/cost before either method is called. Never retry automatically.
export class ElevenLabsVoice implements SpeechToTextProvider, TextToSpeechProvider {
  readonly #key: string
  readonly #voiceId: string
  readonly #transport: typeof fetch

  constructor(key: string, voiceId: string, transport: typeof fetch = globalThis.fetch) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(voiceId)) throw new Error('invalid_elevenlabs_voice')
    this.#key = key
    this.#voiceId = voiceId
    this.#transport = transport
  }

  async #request(path: string, body: FormData | string, signal: AbortSignal, json = false) {
    signal.throwIfAborted()
    let response: Response
    try {
      response = await this.#transport(endpoint + path, {
        method: 'POST', body, signal, redirect: 'error',
        headers: { 'xi-api-key': this.#key, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      })
    } catch {
      signal.throwIfAborted()
      throw new VoiceProviderError('provider_connection')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 401 || response.status === 403) throw new VoiceProviderError('provider_auth', true)
      if (response.status === 402) throw new VoiceProviderError('provider_quota', true)
      if (response.status === 404) throw new VoiceProviderError('provider_model', true)
      if (response.status === 429) throw new VoiceProviderError('provider_rate_limit', true)
      if (response.status === 400 || response.status === 422) throw new VoiceProviderError('provider_unavailable', true)
      throw new VoiceProviderError('provider_unavailable')
    }
    return response
  }

  async #read(response: Response, signal: AbortSignal, limit: number): Promise<Buffer> {
    if (!response.body) throw new VoiceProviderError('provider_unavailable')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      for (;;) {
        signal.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        length += part.value.byteLength
        if (length > limit) throw new VoiceProviderError('response_limit')
        chunks.push(part.value)
      }
      signal.throwIfAborted()
      return Buffer.concat(chunks, length)
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }

  async transcribe(wav: Buffer, language: VoiceLanguage, signal: AbortSignal) {
    const form = new FormData()
    form.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav')
    form.set('model_id', elevenSttModel)
    form.set('tag_audio_events', 'false')
    form.set('timestamps_granularity', 'none')
    form.set('diarize', 'false')
    if (language !== 'auto') form.set('language_code', language)
    const response = await this.#request('/speech-to-text', form, signal)
    const bytes = await this.#read(response, signal, 256 * 1024)
    let result: { text?: unknown; language_code?: unknown }
    try {
      result = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new VoiceProviderError('provider_unavailable')
    } finally {
      bytes.fill(0)
    }
    if (!result || typeof result.text !== 'string') throw new VoiceProviderError('provider_unavailable')
    const code = result.language_code
    const languages: Locale[] = code === 'kk' || code === 'kaz' ? ['kk'] : code === 'ru' || code === 'rus' ? ['ru'] : []
    // Provider response does not establish a final charge in USD.
    // Runtime must reconcile actual subscription credits separately.
    return { text: result.text, languages }
  }

  async speak(text: string, _voice: MaleVoice, signal: AbortSignal) {
    // One owner-selected multilingual voice, not an Azure voice identifier.
    const response = await this.#request('/text-to-speech/' + this.#voiceId + '?output_format=mp3_44100_128',
      JSON.stringify({ text, model_id: elevenTtsModel }), signal, true)
    const audio = await this.#read(response, signal, 4 * 1024 * 1024)
    if (!audio.length) throw new VoiceProviderError('voice_audio')
    return { audio, type: 'audio/mpeg' as const }
  }
}
