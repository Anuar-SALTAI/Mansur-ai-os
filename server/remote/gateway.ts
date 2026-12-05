import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { RemoteFlags, RemotePairing, RemoteView } from '../../shared/remote.ts'
import type { Principal } from '../access.ts'
import { taskId } from '../agents/request.ts'
import { CoreError } from '../errors.ts'
import type { Memory } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'

const ticketDuration = 5 * 60_000
const deviceDuration = 30 * 86_400_000
const sessionDuration = 8 * 3_600_000
const hex = (value: string) => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const encoded = /^[A-Za-z0-9_-]{43}$/u
export const deviceCookie = '__Host-mansur-device'

export function remoteOrigin(value?: string) {
  if (!value) return undefined
  const uri = new URL(value)
  const domain = uri.hostname
  const octets = domain.split('.').map(Number)
  const privateAddress = isIP(domain) === 4 && (octets[0] === 10 || octets[0] === 192 && octets[1] === 168 ||
    octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31 ||
    octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
  if (uri.origin !== value || uri.protocol !== 'https:' ||
    !(privateAddress || domain.endsWith('.ts.net') || domain.endsWith('.home.arpa'))) throw new CoreError('invalid_request')
  return uri
}

type Pairing = RemotePairing & { expires: number }
type Candidate = { user: number; chat: number; pairing: Pairing }
type Session = { id: string; expires: number; abort: AbortController }
export type ChannelAdapter<Event> = { start(): void; stop(): Promise<void>; accept(event: Event, signal: AbortSignal): Promise<void> }
export const whatsappAdapter: ChannelAdapter<unknown> = {
  start() {}, async stop() {},
  async accept() { throw new CoreError('forbidden') },
}

function flags(input: unknown): RemoteFlags {
  if (!input || typeof input !== 'object') throw new CoreError('invalid_request')
  const data = input as Record<string, unknown>
  const { cloud, internet, voice, memory, notify, shareResults } = data
  if (typeof cloud !== 'boolean' || typeof internet !== 'boolean' || typeof voice !== 'boolean' ||
    typeof memory !== 'boolean' || typeof notify !== 'boolean' || typeof shareResults !== 'boolean') throw new CoreError('invalid_request')
  return { cloud, internet, voice, memory, notify, shareResults }
}

export function privateTelegram(user: unknown, chat: unknown, type: unknown): user is number {
  return type === 'private' && typeof user === 'number' && Number.isSafeInteger(user) && user > 0 && user === chat
}

export class RemoteGateway {
  readonly origin?: URL
  readonly telegram: boolean
  readonly #memory: Memory
  readonly #password: Buffer
  readonly #now: () => number
  readonly #pairings = new Map<string, Pairing>()
  readonly #sessions = new Map<string, Session>()
  readonly #telegramAbort = new Map<string, AbortController>()
  #candidate?: Candidate
  readonly #management = { until: 0, failures: 0 }
  readonly #login = { until: 0, failures: 0 }
  #telegramStatus: RemoteView['telegramStatus']

  constructor(memory: Memory, password: string, origin?: URL, telegram = false, now = Date.now) {
    this.#memory = memory
    this.#password = Buffer.from(hex(password), 'hex')
    this.origin = origin
    this.telegram = telegram
    this.#telegramStatus = telegram ? 'waiting' : 'disabled'
    this.#now = now
  }

  view(): RemoteView {
    const now = this.#now()
    const data = this.#candidate
    return { android: this.origin?.origin ?? null, telegram: this.telegram, telegramStatus: this.#telegramStatus,
      devices: this.#memory.remote.devices(now), whatsapp: 'disabled',
      ...(data && data.pairing.expires > now && { candidate: { user: data.user, chat: data.chat, expires: data.pairing.expires } }) }
  }

  pollStatus(status: 'polling' | 'error') { if (this.telegram) this.#telegramStatus = status }

  #attempt(throttle: { until: number; failures: number }, check: () => boolean) {
    const now = this.#now()
    if (now < throttle.until) throw new CoreError('login_limited')
    if (check()) { throttle.failures = 0; return }
    if (++throttle.failures >= 8) { throttle.until = now + 60_000; throttle.failures = 0 }
    throw new CoreError('unauthorized')
  }

  manage(values: Record<string, unknown>) {
    if (typeof values.password !== 'string' || values.password.length > 256) throw new CoreError('invalid_request')
    const supplied = values.password
    this.#attempt(this.#management, () => timingSafeEqual(this.#password, Buffer.from(hex(supplied), 'hex')))
    const { action, id } = values
    const now = this.#now()
    if (action === 'pair') {
      if (!values.pairing || typeof values.pairing !== 'object') throw new CoreError('invalid_request')
      const { channel, label, conversation } = values.pairing as Record<string, unknown>
      if (channel !== 'android' && channel !== 'telegram') throw new CoreError('invalid_request')
      const settings = flags((values.pairing as Record<string, unknown>).flags)
      if (typeof label !== 'string' || !label.trim() || label.length > 64) throw new CoreError('invalid_request')
      assertNoMemorySecrets(label)
      if (channel === 'android' ? !this.origin : channel !== 'telegram' || !this.telegram ||
        !taskId(conversation) || !this.#memory.find('local-owner', conversation)) throw new CoreError('invalid_request')
      if (this.#memory.remote.devices(now).length >= 12) throw new CoreError('response_limit')
      for (const [code, pair] of this.#pairings) if (pair.expires <= now || pair.channel === channel) this.#pairings.delete(code)
      if (channel === 'telegram') this.#candidate = undefined
      const code = secret()
      const expires = now + ticketDuration
      this.#pairings.set(hex(code), { channel, label: label.trim(), conversation: channel === 'telegram' ? String(conversation) : undefined,
        flags: channel === 'telegram' ? { ...settings, memory: false } : settings, expires })
      return { view: this.view(), code, expires }
    }
    if (action === 'confirmTelegram') {
      const candidate = this.#candidate
      if (!candidate || candidate.pairing.expires <= now || candidate.user !== values.user || candidate.chat !== values.chat) throw new CoreError('conflict')
      const { label, flags, conversation } = candidate.pairing
      if (!conversation || !this.#memory.find('local-owner', conversation)) throw new CoreError('not_found')
      const previous = this.#memory.remote.telegram(now)
      if (previous) this.revoke(previous.id)
      const id = this.#memory.remote.add({ label, flags, channel: 'telegram', expires: now + deviceDuration }, now,
        { user: candidate.user, chat: candidate.chat, conversation })
      this.#memory.remote.claimNotice(id, this.#memory.remote.noticeSequence())
      this.#candidate = undefined
      return { view: this.view() }
    }
    if (action === 'revoke' && taskId(id)) {
      this.revoke(id)
      return { view: this.view() }
    }
    throw new CoreError('invalid_request')
  }

  #take(code: string, channel: Pairing['channel']) {
    if (!encoded.test(code)) return
    const key = hex(code)
    const value = this.#pairings.get(key)
    if (!value || value.channel !== channel || value.expires <= this.#now()) return
    this.#pairings.delete(key)
    return value
  }

  login(code: string, cookie?: string) {
    if (!this.origin) throw new CoreError('forbidden')
    let pairing: Pairing | undefined
    let device: ReturnType<Memory['remote']['android']>
    this.#attempt(this.#login, () => {
      if (code) return Boolean(pairing = this.#take(code, 'android'))
      return Boolean(cookie && encoded.test(cookie) && (device = this.#memory.remote.android(hex(cookie), this.#now())))
    })
    const now = this.#now()
    let id = device?.id
    let credential: string | undefined
    if (pairing) {
      if (this.#memory.remote.devices(now).length >= 12) throw new CoreError('response_limit')
      credential = secret()
      id = this.#memory.remote.add({ channel: 'android', label: pairing.label, expires: now + deviceDuration, flags: pairing.flags }, now,
        { digest: hex(credential) })
    }
    if (!id) throw new CoreError('unauthorized')
    for (const [token, state] of this.#sessions) {
      if (state.id === id || state.expires <= now) { state.abort.abort(); this.#sessions.delete(token) }
    }
    const token = secret()
    this.#sessions.set(hex(token), { id, expires: now + sessionDuration, abort: new AbortController() })
    return { token, credential }
  }

  authenticate(header?: string): Principal | undefined {
    const value = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(header ?? '')?.[1]
    if (!value) return
    const session = this.#sessions.get(hex(value))
    if (!session || session.expires <= this.#now() || session.abort.signal.aborted) return
    const device = this.#memory.remote.device(session.id, this.#now())
    if (device?.channel !== 'android') return
    return { userId: 'local-owner', channel: 'remote-web', deviceId: device.id, flags: device.flags,
      signal: AbortSignal.any([session.abort.signal, AbortSignal.timeout(Math.max(1, Math.min(device.expires, session.expires) - this.#now()))]) }
  }

  logout(header?: string, cookie?: string) {
    const value = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(header ?? '')?.[1]
    const token = value && hex(value)
    if (token) {
      this.#sessions.get(token)?.abort.abort()
      this.#sessions.delete(token)
    }
    if (cookie && encoded.test(cookie)) {
      const device = this.#memory.remote.android(hex(cookie), this.#now())
      if (device) this.revoke(device.id)
    }
  }

  revoke(id: string) {
    this.#memory.remote.revoke(id)
    for (const [token, session] of this.#sessions) {
      if (session.id === id) { session.abort.abort(); this.#sessions.delete(token) }
    }
    this.#telegramAbort.get(id)?.abort()
    this.#telegramAbort.delete(id)
  }

  telegramCandidate(code: string, user: number, chat: number) {
    if (!this.telegram || !privateTelegram(user, chat, 'private')) return false
    const pairing = this.#take(code, 'telegram')
    if (!pairing) return false
    this.#candidate = { user, chat, pairing }
    return true
  }

  telegramPrincipal(user: number, chat: number) {
    const now = this.#now()
    const device = this.#memory.remote.telegram(now)
    if (!this.telegram || !device?.conversation || device.user !== user || device.chat !== chat ||
      !privateTelegram(user, chat, 'private')) return
    let active = this.#telegramAbort.get(device.id)
    if (!active) { active = new AbortController(); this.#telegramAbort.set(device.id, active) }
    const principal: Principal = { userId: 'local-owner', channel: 'telegram', deviceId: device.id, flags: device.flags,
      signal: AbortSignal.any([active.signal, AbortSignal.timeout(Math.max(1, Math.min(3_600_000, device.expires - now)))]) }
    return { principal, device, conversation: device.conversation }
  }
}
