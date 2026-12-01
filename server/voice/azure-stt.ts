import type { Locale } from '../../shared/protocol.ts'
import type { VoiceLanguage } from '../../shared/voice.ts'
import { VoiceProviderError, type SpeechToTextProvider } from './providers.ts'
import { azureRegion } from './tariffs.ts'

export class AzureTranscription implements SpeechToTextProvider {
  readonly #key: string
  readonly #transport: typeof fetch
  constructor(key: string, transport: typeof fetch = globalThis.fetch) {
    this.#key = key
    this.#transport = transport
  }
  async transcribe(wav: Buffer, language: VoiceLanguage, signal: AbortSignal) {
    if (language === 'auto') throw new VoiceProviderError('invalid_request', true)
    const locale = language === 'kk' ? 'kk-KZ' : 'ru-RU'
    let response: Response
    try {
      response = await this.#transport(`https://${azureRegion}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${locale}&format=simple`, {
        method: 'POST', signal, redirect: 'error', body: new Uint8Array(wav),
        headers: { 'Ocp-Apim-Subscription-Key': this.#key, 'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000', Accept: 'application/json' },
      })
    } catch {
      signal.throwIfAborted()
      throw new VoiceProviderError('provider_connection')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 401 || response.status === 403) throw new VoiceProviderError('provider_auth', true)
      if (response.status === 429) throw new VoiceProviderError('provider_rate_limit', true)
      if (response.status === 400) throw new VoiceProviderError('provider_unavailable', true)
      throw new VoiceProviderError('provider_unavailable')
    }
    if (!response.body) throw new VoiceProviderError('provider_unavailable')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        signal.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > 256 * 1024) throw new VoiceProviderError('response_limit')
        chunks.push(part.value)
      }
      const value = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as { RecognitionStatus?: string; DisplayText?: string }
      if (value.RecognitionStatus === 'NoMatch' || value.RecognitionStatus === 'InitialSilenceTimeout') return { text: '', languages: [] }
      if (value.RecognitionStatus !== 'Success' || typeof value.DisplayText !== 'string') throw new VoiceProviderError('provider_unavailable')
      const languages: Locale[] = [language]
      return { text: value.DisplayText, languages }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}
