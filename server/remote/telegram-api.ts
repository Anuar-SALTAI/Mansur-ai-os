import { CoreError } from '../errors.ts'
import type { SpeechAudio } from '../voice/providers.ts'
import { telegramVoiceLimit } from './telegram-audio.ts'

export type TelegramVoice = { file_id: string; duration: number; file_size?: number; mime_type?: string }
export type TelegramUpdate = {
  update_id: number
  message?: { date?: number; text?: string; voice?: TelegramVoice; from?: { id?: number; language_code?: string; is_bot?: boolean };
    chat?: { id?: number; type?: string }; forward_origin?: unknown; sender_chat?: unknown; via_bot?: unknown }
}
export interface TelegramTransport {
  poll(offset: number | undefined, signal: AbortSignal): Promise<TelegramUpdate[]>
  send(chat: number, text: string, signal: AbortSignal): Promise<void>
  download(id: string, signal: AbortSignal): Promise<Buffer>
  speak(chat: number, audio: SpeechAudio, signal: AbortSignal): Promise<void>
}

const endpoint = 'https://api.telegram.org'
const validToken = /^\d{4,20}:[A-Za-z0-9_-]{30,80}$/u

async function read(response: Response, limit: number) {
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel()
    throw new CoreError('provider_unavailable')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new CoreError('body_limit')
      chunks.push(value)
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => {})
    for (const chunk of chunks) chunk.fill(0)
  }
}

export class TelegramBotApi implements TelegramTransport {
  readonly #token: string
  readonly #fetch: typeof fetch
  constructor(token: string, transport = fetch) {
    if (!validToken.test(token)) throw new CoreError('invalid_request')
    this.#token = token
    this.#fetch = transport
  }

  async #call(method: string, data: Record<string, unknown> | FormData, signal: AbortSignal, timeout = 10_000) {
    try {
      const form = data instanceof FormData
      const response = await this.#fetch(endpoint + '/bot' + this.#token + '/' + method, {
        method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]), redirect: 'error',
        headers: form ? undefined : { 'Content-Type': 'application/json' },
        body: form ? data : JSON.stringify(data),
      })
      const bytes = await read(response, 256 * 1024)
      try {
        const { ok, result } = JSON.parse(bytes.toString('utf8'))
        if (ok === true) return result as unknown
      } finally { bytes.fill(0) }
    } catch { /* A transport failure must not expose URLs containing the credential. */ }
    throw new CoreError('provider_unavailable')
  }

  async poll(offset: number | undefined, signal: AbortSignal) {
    const result = await this.#call('getUpdates', { offset, timeout: 12, limit: 20, allowed_updates: ['message'] }, signal, 18_000)
    if (!Array.isArray(result)) throw new CoreError('provider_unavailable')
    return result.slice(0, 20) as TelegramUpdate[]
  }

  async send(chat: number, text: string, signal: AbortSignal) {
    await this.#call('sendMessage', { chat_id: chat, text: text.slice(0, 3800), link_preview_options: { is_disabled: true } }, signal)
  }

  async download(id: string, signal: AbortSignal) {
    if (!/^[A-Za-z0-9_-]{3,512}$/u.test(id)) throw new CoreError('voice_audio')
    const file = await this.#call('getFile', { file_id: id }, signal) as { file_path?: string; file_size?: number } | undefined
    const path = file?.file_path
    if (typeof path !== 'string' || !/^voice\/[A-Za-z0-9_.-]{1,120}\.(?:oga|ogg|opus)$/u.test(path) ||
      (file?.file_size !== undefined && file.file_size > telegramVoiceLimit)) throw new CoreError('voice_audio')
    try {
      return await read(await this.#fetch(endpoint + '/file/bot' + this.#token + '/' + path,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'error' }), telegramVoiceLimit)
    } catch { throw new CoreError('provider_unavailable') }
  }

  async speak(chat: number, audio: SpeechAudio, signal: AbortSignal) {
    const mp3 = audio.type === 'audio/mpeg'
    const form = new FormData()
    form.set('chat_id', String(chat))
    form.set(mp3 ? 'voice' : 'document', new Blob([new Uint8Array(audio.audio)], { type: audio.type }), mp3 ? 'mansur.mp3' : 'mansur.wav')
    await this.#call(mp3 ? 'sendVoice' : 'sendDocument', form, signal)
  }
}
