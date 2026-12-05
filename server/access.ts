import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { RemoteFlags } from '../shared/remote.ts'

type Identity = Readonly<{
  userId: string
  deviceId: string
}>
export type Principal = Identity & ({ channel: 'local-web' } |
  { channel: 'remote-web' | 'telegram'; flags: RemoteFlags; signal: AbortSignal })

export type Operation = 'conversation:list' | 'conversation:create' | 'conversation:read'
  | 'conversation:delete' | 'conversation:consent' | 'turn:start' | 'turn:cancel' | 'provider:status'
  | 'settings:read' | 'settings:write' | 'billing:reconcile' | 'voice:manage' | 'memory:read' | 'memory:write'
  | 'backup:read' | 'backup:manage' | 'agents:read' | 'agents:manage'

const operations = new Set<Operation>([
  'conversation:list', 'conversation:create', 'conversation:read', 'conversation:delete', 'conversation:consent',
  'turn:start', 'turn:cancel', 'provider:status', 'settings:read', 'settings:write', 'billing:reconcile', 'voice:manage', 'memory:read', 'memory:write',
  'backup:read', 'backup:manage', 'agents:read', 'agents:manage',
])

export function permits(principal: Principal, operation: Operation) {
  if (principal.userId !== 'local-owner' || !operations.has(operation)) return false
  if (principal.channel === 'local-web') return true
  if (principal.signal.aborted) return false
  if (operation === 'voice:manage') return principal.flags.voice
  if (operation === 'memory:read' || operation === 'memory:write') return principal.channel === 'remote-web' && principal.flags.memory
  return remoteOperations.has(operation)
}

const remoteOperations = new Set<Operation>(['conversation:list', 'conversation:create', 'conversation:read',
  'turn:start', 'turn:cancel', 'provider:status', 'settings:read', 'agents:read', 'agents:manage'])

export function channelAllows(principal: Principal, scope: keyof RemoteFlags) {
  return principal.channel === 'local-web' || (!principal.signal.aborted && principal.flags[scope])
}

const hash = (value: string) => createHash('sha256').update(value).digest()
const SESSION_TTL = 8 * 60 * 60 * 1_000
const LOGIN_WINDOW = 60_000
const MAX_FAILURES = 8
const MAX_SESSIONS = 16

export function localAccess(password: string) {
  const passwordHash = hash(password)
  const sessions = new Map<string, { principal: Principal; expiresAt: number }>()
  let failures = 0
  let nextWindow = 0

  return {
    login(candidate: string): { token: string } | { error: 'unauthorized' | 'login_limited' } {
      const now = Date.now()
      if (now >= nextWindow) {
        failures = 0
        nextWindow = now + LOGIN_WINDOW
      }
      if (failures >= MAX_FAILURES) return { error: 'login_limited' }
      if (!timingSafeEqual(hash(candidate), passwordHash)) {
        failures++
        return { error: 'unauthorized' }
      }
      failures = 0
      for (const [key, session] of sessions) {
        if (session.expiresAt <= now) sessions.delete(key)
      }
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next()
        if (!oldest.done) sessions.delete(oldest.value)
      }
      const token = randomBytes(32).toString('base64url')
      sessions.set(hash(token).toString('hex'), {
        principal: { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' },
        expiresAt: now + SESSION_TTL,
      })
      return { token }
    },
    authenticate(authorization?: string) {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1]
      if (!token) return undefined
      const key = hash(token).toString('hex')
      const session = sessions.get(key)
      if (!session) return undefined
      if (session.expiresAt <= Date.now()) {
        sessions.delete(key)
        return undefined
      }
      return session.principal
    },
  }
}
