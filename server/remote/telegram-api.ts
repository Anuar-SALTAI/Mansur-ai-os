import { CoreError } from '../errors.ts'
import type { SpeechAudio } from '../voice/providers.ts'
import { telegramVoiceLimit } from './telegram-audio.ts'
import { voiceStage, type TelegramVoiceAudit } from './telegram-voice-diagnostics.ts'

export type TelegramVoice = { file_id: string; duration: number; file_size?: number; mime_type?: string }
export type TelegramUpdate = {
  update_id: number
  message?: { date?: number; text?: string; voice?: TelegramVoice; from?: { id?: number; language_code?: string; is_bot?: boolean };
    chat?: { id?: number; type?: string }; forward_origin?: unknown; sender_chat?: unknown; via_bot?: unknown }
}
export interface TelegramTransport {
  poll(offset: number | undefined, signal: AbortSignal): Promise<TelegramUpdate[]>
  send(chat: number, text: string, signal: AbortSignal): Promise<void>
  download(id: string, signal: AbortSignal, audit?: TelegramVoiceAudit): Promise<Buffer>
  speak(chat: number, audio: SpeechAudio, signal: AbortSignal): Promise<void>
}

const endpoint = 'https://api.telegram.org'
const validToken = /^\d{4,20}:[A-Za-z0-9_-]{30,80}$/u
const validFileId = /^[A-Za-z0-9_-]{3,512}$/u

function telegramStatus(status: unknown) {
  const code = status === 401 || status === 403 ? 'provider_auth' : status === 429 ? 'provider_rate_limit' :
    status === 400 ? 'invalid_request' : 'provider_unavailable'
  return new CoreError(code)
}

function transportError(error: unknown, deadline: AbortSignal) {
  return deadline.aborted ? new CoreError('timeout') :
    error instanceof CoreError ? error : new CoreError('provider_connection')
}

async function read(response: Response, limit: number) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw telegramStatus(response.status)
  }
  if (!response.body || Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel().catch(() => {})
    throw new CoreError(response.body ? 'body_limit' : 'provider_empty')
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
    reader.releaseLock()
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
    const deadline = AbortSignal.timeout(timeout)
    try {
      const form = data instanceof FormData
      const response = await this.#fetch(endpoint + '/bot' + this.#token + '/' + method, {
        method: 'POST', signal: AbortSignal.any([signal, deadline]), redirect: 'error',
        headers: form ? undefined : { 'Content-Type': 'application/json' },
        body: form ? data : JSON.stringify(data),
      })
      const bytes = await read(response, 256 * 1024)
      let payload: { ok?: unknown; result?: unknown; error_code?: unknown } | null
      try {
        payload = JSON.parse(bytes.toString('utf8'))
      } catch {
        throw new CoreError('provider_json_invalid')
      } finally { bytes.fill(0) }
      if (payload?.ok === true) return payload.result
      throw telegramStatus(payload?.error_code)
    } catch (error) {
      // Do not propagate transport errors that may contain a credential in the URL.
      throw transportError(error, deadline)
    }
  }

  async poll(offset: number | undefined, signal: AbortSignal) {
    const result = await this.#call('getUpdates', { offset, timeout: 12, limit: 20, allowed_updates: ['message'] }, signal, 18_000)
    if (!Array.isArray(result)) throw new CoreError('provider_unavailable')
    return result.slice(0, 20) as TelegramUpdate[]
  }

  async send(chat: number, text: string, signal: AbortSignal) {
    await this.#call('sendMessage', { chat_id: chat, text: text.slice(0, 3800), link_preview_options: { is_disabled: true } }, signal)
  }

  async download(id: string, signal: AbortSignal, audit?: TelegramVoiceAudit) {
    await voiceStage('file_id', signal, audit, () => {
      if (typeof id !== 'string' || !validFileId.test(id)) throw new CoreError('voice_audio')
    })
    const file = await voiceStage('get_file', signal, audit, () => this.#call('getFile', { file_id: id }, signal)) as
      { file_path?: unknown; file_size?: unknown } | undefined
    const path = await voiceStage('file_path', signal, audit, () => {
      if (typeof file?.file_path !== 'string' || !/^voice\/[A-Za-z0-9_.-]{1,120}\.(?:oga|ogg|opus)$/u.test(file.file_path)) {
        throw new CoreError('voice_audio')
      }
      if (file.file_size !== undefined && (typeof file.file_size !== 'number' || !Number.isSafeInteger(file.file_size) ||
        file.file_size <= 0 || file.file_size > telegramVoiceLimit)) throw new CoreError('voice_length')
      return file.file_path
    })
    return voiceStage('download', signal, audit, async () => {
      const deadline = AbortSignal.timeout(10_000)
      try {
        const response = await this.#fetch(endpoint + '/file/bot' + this.#token + '/' + path,
          { signal: AbortSignal.any([signal, deadline]), redirect: 'error' })
        return await read(response, telegramVoiceLimit)
      } catch (error) {
        throw transportError(error, deadline)
      }
    })
  }

  async speak(chat: number, audio: SpeechAudio, signal: AbortSignal) {
    const mp3 = audio.type === 'audio/mpeg'
    const form = new FormData()
    form.set('chat_id', String(chat))
    form.set(mp3 ? 'voice' : 'document', new Blob([new Uint8Array(audio.audio)], { type: audio.type }), mp3 ? 'mansur.mp3' : 'mansur.wav')
    await this.#call(mp3 ? 'sendVoice' : 'sendDocument', form, signal)
  }
}
