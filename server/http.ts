import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { API, locales, MAX_MESSAGE, type ErrorCode, type Locale } from '../shared/protocol.ts'
import { readResearchInput } from '../shared/internet.ts'
import { documentByteLimit } from '../shared/knowledge.ts'
import { readBackupRequest } from '../shared/backup.ts'
import type { BackupClient } from './backup/ipc.ts'
import { BackupError, backupProblem } from './backup/error.ts'
import { MAX_RECORD_BYTES, readVoiceTiming } from '../shared/voice.ts'
import type { VoiceSessionManager } from './voice/session.ts'
import { localAccess, permits } from './access.ts'
import type { MansurCore } from './core.ts'
import { AcademyError, CoreError, DocumentError } from './errors.ts'
import { deviceCookie, type RemoteGateway } from './remote/gateway.ts'
import type { DiagnosticState } from '../shared/diagnostics.ts'
import { abortable } from './providers/abortable.ts'

export const HOST = '127.0.0.1'
const SOCKET_IDLE_MS = 70_000
const BODY_LIMIT = 24 * 1024
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const isId = new RegExp(`^${ID}$`)
const agentTaskPath = new RegExp(`^${API}/agents/tasks/(${ID})$`)
const detailPath = new RegExp(`^${API}/conversations/(${ID})$`)
const consentPath = new RegExp(`^${API}/conversations/(${ID})/cloud-consent$`)
const turnsPath = new RegExp(`^${API}/conversations/(${ID})/turns$`)
const cancelPath = new RegExp(`^${API}/conversations/(${ID})/turns/(${ID})/cancel$`)

const memoryPath = new RegExp(`^${API}/memory/(${ID})$`)
const memoryRevisionsPath = new RegExp(`^${API}/memory/(${ID})/revisions$`)
const dialogueMemoryPath = new RegExp(`^${API}/conversations/(${ID})/memory$`)

const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=(), on-device-speech-recognition=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
}

const statusByError: Record<ErrorCode, number> = {
  unauthorized: 401, forbidden: 403, invalid_request: 400, body_limit: 413,
  not_found: 404, busy: 409, conflict: 409, login_limited: 429,
  provider_auth: 502, provider_rate_limit: 502, provider_unavailable: 502,
  provider_incomplete: 502, provider_empty: 502, provider_json_invalid: 502, provider_schema_invalid: 502, provider_schema_rejected: 502, provider_refused: 502, timeout: 504, response_limit: 502, server_error: 500,
  provider_connection: 502, provider_filtered: 502, provider_message_limit: 502, output_token_limit: 502,
  continuation_unavailable: 409, connection_lost: 503, provider_quota: 502, provider_model: 502,
  memory_secret: 400, memory_conflict: 409, memory_limit: 409, memory_command: 409, memory_consent: 403,
  voice_disabled: 403, voice_consent: 403, voice_audio: 400, voice_length: 400, voice_empty: 400, voice_session: 409,
  budget_limit: 409, cloud_disabled: 403, cloud_consent: 403, model_not_allowed: 400, price_unknown: 409,
  backup_finance: 409,
  internet_off: 403, internet_consent: 403, internet_target: 400, internet_query: 400, internet_unavailable: 502,
}

function json(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

async function readBytes(req: IncomingMessage, limit: number) {
  if (Number(req.headers['content-length']) > limit) throw new CoreError('body_limit')
  let length = 0
  const chunks: Buffer[] = []
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      chunks.push(chunk)
      length += chunk.length
      if (length > limit) throw new CoreError('body_limit')
    }
    return Buffer.concat(chunks, length)
  } finally {
    chunks.forEach((chunk) => chunk.fill(0))
  }
}

async function body(req: IncomingMessage, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new CoreError('invalid_request')
  }
  const data = await readBytes(req, limit)
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    throw new CoreError('invalid_request')
  }
  throw new CoreError('invalid_request')
}

function cursor(url: URL) {
  const before = url.searchParams.get('before') ?? undefined
  if (before !== undefined && !isId.test(before)) throw new CoreError('invalid_request')
  return before
}

const assetTypes: Record<string, string> = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
}

export function staticFiles(dist: string) {
  const files = new Map<string, { path: string; type: string }>([
    ['/', { path: join(dist, 'index.html'), type: 'text/html; charset=utf-8' }],
  ])
  for (const entry of readdirSync(join(dist, 'assets'), { withFileTypes: true })) {
    const ext = /\.(js|css|svg)$/.exec(entry.name)?.[1]
    if (!entry.isFile() || !ext || !/^[\w.-]+$/.test(entry.name)) continue
    files.set(`/assets/${entry.name}`, { path: join(dist, 'assets', entry.name), type: assetTypes[ext] })
  }
  if (!statSync(join(dist, 'index.html')).isFile()) throw new Error('build_missing')
  return files
}

type AuditEvent = 'login_ok' | 'unexpected_error'

function allowedRemote(path: string, method: string | undefined) {
  const name = path.slice(API.length)
  if (method === 'GET') return ['/settings', '/provider', '/conversations', '/agents', '/agent-factory', '/autonomy', '/voice/settings', '/memory', '/memory/policy'].includes(name) ||
    detailPath.test(path) || consentPath.test(path) || agentTaskPath.test(path) || /^\/autonomy\/runs\/[0-9a-f-]{36}$/u.test(name)
  if (method === 'PUT') return name === '/autonomy'
  if (method !== 'POST') return false
  return ['/conversations', '/agents/control', '/agents/proposals', '/agents/tasks', '/agent-factory/proposals', '/autonomy', '/autonomy/resume',
    '/voice/transcribe', '/voice/speak'].includes(name) || turnsPath.test(path) || cancelPath.test(path)
}

function readDeviceCookie(value?: string) {
  if (!value) return
  const cookies = value.split(';').map((part) => part.trim()).filter((part) => part.startsWith(deviceCookie + '='))
  return cookies.length === 1 ? cookies[0].slice(deviceCookie.length + 1) : undefined
}

const writeDeviceCookie = (value: string, age: number) => `${deviceCookie}=${value}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}`

export function integrationApi(options: {
  core: () => MansurCore
  password: string
  voice?: () => VoiceSessionManager
  backup?: BackupClient
  files?: ReturnType<typeof staticFiles>
  audit?: (event: AuditEvent) => void
  gateway?: () => RemoteGateway | undefined
  remote?: true
}) {
  const access = localAccess(options.password)
  const server = createServer({
    headersTimeout: 8_000, requestTimeout: 10_000, connectionsCheckingInterval: 1_000,
    maxHeaderSize: 8 * 1024,
  }, (req, res) => {
    for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value)
    void route(req, res).catch((error: unknown) => {
      if (res.destroyed) return
      if (res.headersSent) {
        res.destroy()
        return
      }
      const code = error instanceof CoreError ? error.code : 'server_error'
      if (code === 'server_error') options.audit?.('unexpected_error')
      if (!req.complete || code === 'body_limit') res.setHeader('Connection', 'close')
      if (code === 'login_limited') res.setHeader('Retry-After', '60')
      const budget = error instanceof CoreError ? error.budget : undefined
      json(res, statusByError[code], { error: code, ...(budget ? { budget } : {}),
        ...(error instanceof DocumentError ? { documentProblem:error.reason } : {}),
        ...(error instanceof AcademyError ? { academyReason: error.academyReason } : {}) })
    })
  })
  server.maxConnections = 32
  server.maxRequestsPerSocket = 100
  server.setTimeout(SOCKET_IDLE_MS, (socket) => socket.destroy())

  async function route(req: IncomingMessage, res: ServerResponse) {
    const address = server.address()
    if (!address || typeof address === 'string' || address.address !== HOST) throw new CoreError('forbidden')
    const gateway = options.gateway?.()
    const remote = options.remote ? gateway?.origin : undefined
    if (options.remote && (!remote || req.socket.remoteAddress !== HOST || req.headers['x-forwarded-proto'] !== 'https')) throw new CoreError('forbidden')
    const host = remote?.host ?? `${HOST}:${address.port}`
    const origin = remote?.origin ?? `http://${host}`
    if (req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== origin)) {
      throw new CoreError('forbidden')
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new CoreError('invalid_request')
    const url = new URL(req.url, origin)
    if (url.origin !== origin) throw new CoreError('invalid_request')
    const method = req.method

    if (method === 'GET' || method === 'HEAD') {
      const file = options.files?.get(url.pathname)
      if (file) {
        res.writeHead(200, { 'Content-Type': file.type })
        if (method === 'HEAD') res.end()
        else await pipeline(createReadStream(file.path), res)
        return
      }
    }
    if (!url.pathname.startsWith(API + '/')) throw new CoreError('not_found')
    const fetchSite = req.headers['sec-fetch-site']
    if ((fetchSite && fetchSite !== 'same-origin') || (method !== 'GET' && req.headers.origin !== origin)) {
      throw new CoreError('forbidden')
    }

    if (method === 'POST' && url.pathname === API + '/session') {
      const { password } = await body(req)
      if (typeof password !== 'string' || password.length > 256) throw new CoreError('invalid_request')
      if (remote && gateway) {
        const result = gateway.login(password, readDeviceCookie(req.headers.cookie))
        if (result.credential) res.setHeader('Set-Cookie', writeDeviceCookie(result.credential, 30 * 86_400))
        return json(res, 201, { token: result.token })
      }
      const result = access.login(password)
      if ('error' in result) throw new CoreError(result.error)
      options.audit?.('login_ok')
      json(res, 201, result)
      return
    }

    if (remote && gateway && url.pathname === API + '/remote/logout' && method === 'POST') {
      gateway.logout(req.headers.authorization, readDeviceCookie(req.headers.cookie))
      res.setHeader('Set-Cookie', writeDeviceCookie('', 0))
      res.writeHead(204).end()
      return
    }
    const principal = remote ? gateway?.authenticate(req.headers.authorization) : access.authenticate(req.headers.authorization)
    if (!principal) throw new CoreError('unauthorized')
    if (remote && !allowedRemote(url.pathname, method)) throw new CoreError('forbidden')
    if (url.pathname===API+'/diagnostics' && method==='GET') {
      if(principal.channel!=='local-web' || req.headers.origin && req.headers.origin!==origin)throw new CoreError('forbidden')
      let backup:DiagnosticState='not_configured'
      if(options.backup)try {
        const report=await abortable(()=>options.backup!({action:'report'}),AbortSignal.timeout(5000))
        backup='report' in report && report.report.locations.some(({archives})=>archives.some(({verifiedAt})=>verifiedAt)) ? 'ok' : 'attention'
      } catch { backup='error' }
      const telegram=gateway?.view().telegramStatus
      return json(res,200,options.core().diagnostics(principal,{backup,telegram:telegram==='polling' ? 'ok' :
        !telegram || telegram==='disabled' ? 'not_configured' : 'attention',tailscale:gateway?.origin ? 'not_checked' : 'not_configured'}))
    }
    if (!remote && gateway && url.pathname === API + '/remote') {
      if (method === 'GET') return json(res, 200, gateway.view())
      if (method === 'POST') return json(res, 200, gateway.manage(await body(req)))
    }
    if (url.pathname === API + '/accountability' && method === 'GET') return json(res, 200, options.core().accountability.view(principal))
    if (url.pathname === API + '/accountability' && method === 'POST')
      return json(res, 200, options.core().accountability.manage(principal, await body(req)))
    const academyMaterial=new RegExp('^'+API+'/agent-academy/materials/('+ID+')/(\\d+)$','u').exec(url.pathname)
    if(academyMaterial && method==='GET')return json(res,200,options.core().academy.learningMaterial(principal,academyMaterial[1],Number(academyMaterial[2])))
    if (url.pathname === API + '/agent-academy' && method === 'GET') return json(res, 200, options.core().academy.view(principal))
    if (url.pathname === API + '/agent-academy' && method === 'POST')
      return json(res, 200, options.core().academy.manage(principal, await body(req, 64 * 1024)))
    if (url.pathname === API + '/agent-factory' && method === 'GET') return json(res, 200, options.core().factory.view(principal))
    if (url.pathname === API + '/agent-factory/proposals' && method === 'POST')
      return json(res, 200, options.core().factory.propose(principal, await body(req)))
    if (url.pathname === API + '/agent-factory/manage' && method === 'POST')
      return json(res, 200, options.core().factory.manage(principal, await body(req, 64 * 1024)))
    if (url.pathname.startsWith(API + '/agent-factory/agents/') && method === 'GET')
      return json(res, 200, options.core().factory.detail(principal, url.pathname.slice((API + '/agent-factory/agents/').length)))
    if (url.pathname === API + '/agents' && method === 'GET') return json(res, 200, options.core().agents.view(principal))
    if (url.pathname === API + '/agents/control' && method === 'POST') {
      return json(res, 200, options.core().agents.control(principal, await body(req)))
    }
    if (url.pathname === API + '/agents/preferences' && method === 'PUT') {
      return json(res, 200, options.core().agents.savePreferences(principal, await body(req)))
    }
    if (url.pathname === API + '/agents/proposals' && method === 'POST') {
      return json(res, 202, options.core().agents.acceptProposal(principal, await body(req)))
    }
    if (url.pathname === API + '/agents/tasks' && method === 'POST') {
      return json(res, 202, options.core().agents.start(principal, await body(req)))
    }
    if (url.pathname === API + '/research-documents' && method === 'GET')
      return json(res, 200, options.core().agents.documents(principal))
    if (url.pathname === API + '/research-documents' && method === 'POST') {
      const controller = new AbortController()
      const cancel = () => controller.abort(new CoreError('connection_lost'))
      const mime = req.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? ''
      if (!/^(?:identity)?$/iu.test(req.headers['content-encoding'] ?? '')) throw new DocumentError('format')
      const name = url.searchParams.get('name') ?? ''
      res.once('close',cancel)
      const bytes = await readBytes(req,documentByteLimit)
      try { return json(res,201,await options.core().agents.importDocument(principal,mime,name,bytes,controller.signal)) }
      finally { bytes.fill(0); res.off('close',cancel) }
    }
    const learningQuote=new RegExp('^'+API+'/research-documents/('+ID+')/learning/quote$','u').exec(url.pathname)
    if(learningQuote && method==='POST')
      return json(res,200,options.core().agents.learningQuote(principal,learningQuote[1],await body(req)))
    const learningPath=new RegExp('^'+API+'/research-documents/('+ID+')/learning$','u').exec(url.pathname)
    if (learningPath && (method==='GET' || method==='POST'))
      return json(res,method==='POST' ? 202 : 200,options.core().agents.documentLearning(principal,learningPath[1],method==='POST' ? await body(req) : undefined))
    const learningDiagnostic=new RegExp('^'+API+'/professional-learning/('+ID+')/diagnostic$','u').exec(url.pathname)
    if(learningDiagnostic && method==='GET')
      return json(res,200,options.core().agents.learningDiagnostics(principal,learningDiagnostic[1]))
    const learningSynthesis=new RegExp('^'+API+'/professional-learning/('+ID+')/synthesis(/quote)?$','u').exec(url.pathname)
    if(learningSynthesis && method==='POST')
      return json(res,learningSynthesis[2] ? 200 : 202,options.core().agents.learningSynthesis(principal,learningSynthesis[1],await body(req),Boolean(learningSynthesis[2])))
    const studyPath=new RegExp('^'+API+'/professional-learning/('+ID+')$','u').exec(url.pathname)
    if (studyPath && (method==='GET' || method==='POST'))
      return json(res,200,options.core().agents.study(principal,studyPath[1],method==='POST' ? await body(req) : undefined))
    if (url.pathname.startsWith(API + '/research-documents/')) {
      const id = url.pathname.slice((API+'/research-documents/').length)
      if (method==='GET') return json(res,200,options.core().agents.document(principal,id,url.searchParams.get('q') ?? '',Number(url.searchParams.get('offset') ?? 0)))
      if (method==='DELETE') { options.core().agents.removeDocument(principal,id); return res.writeHead(204).end() }
    }
    const agentTask = agentTaskPath.exec(url.pathname)
    if (agentTask && method === 'GET') return json(res, 200, options.core().agents.detail(principal, agentTask[1]))
    if (url.pathname === API + '/autonomy') {
      if (method === 'GET') return json(res, 200, options.core().autonomy.view(principal))
      if (method === 'PUT') return json(res, 200, options.core().autonomy.save(principal, await body(req)))
      if (method === 'POST') return json(res, 200, options.core().autonomy.control(principal, await body(req)))
    }
    if (url.pathname === API + '/autonomy/resume' && method === 'POST')
      return json(res, 200, options.core().autonomy.resume(principal, await body(req)))
    if (url.pathname.startsWith(API + '/autonomy/runs/') && method === 'GET')
      return json(res, 200, options.core().autonomy.detail(principal, url.pathname.slice((API + '/autonomy/runs/').length)))
    if (url.pathname === API + '/backup/finance' && method === 'POST') {
      return json(res, 200, { finance: options.core().recoveryFinance(principal, await body(req)) })
    }
    if (url.pathname === API + '/backup' && (method === 'GET' || method === 'POST')) {
      if (!options.backup) throw new CoreError('not_found')
      const request = method === 'GET' ? { action: 'report' } as const : readBackupRequest(await body(req))
      if (!request) throw new CoreError('invalid_request')
      if (!permits(principal, request.action === 'report' ? 'backup:read' : 'backup:manage')) throw new CoreError('forbidden')
      res.setTimeout(0)
      try {
        if ('passphrase' in request && request.passphrase === options.password) throw new BackupError('invalid')
        const response = await options.backup(request)
        if ('report' in response) response.report.finance = options.core().recoveryFinance(principal)
        return json(res, 200, response)
      } catch (error) {
        const problem = backupProblem(error)
        return json(res, problem === 'invalid' || problem === 'bad_archive' ? 400 : 409, { problem })
      } finally { res.socket?.setTimeout(SOCKET_IDLE_MS) }
    }
    if (url.pathname.startsWith(API + '/voice/')) {
      const voice = options.voice?.()
      if (!voice) throw new CoreError('not_found')
      const path = url.pathname.slice(API.length)
      if (path === '/voice/settings') {
        if (method === 'GET') return json(res, 200, voice.report(principal))
        if (method === 'PUT') return json(res, 200, voice.update(principal, await body(req)))
      }
      if (method !== 'POST') throw new CoreError('not_found')
      const disconnect = new AbortController()
      const close = () => disconnect.abort()
      res.once('close', close)
      if (res.destroyed) close()
      try {
        if (path === '/voice/transcribe') {
          const conversation = url.searchParams.get('conversation')
          const operation = url.searchParams.get('operation')
          if (!conversation || !operation || !isId.test(conversation) || !isId.test(operation) ||
              req.headers['content-type'] !== 'audio/wav') throw new CoreError('invalid_request')
          const audio = await readBytes(req, MAX_RECORD_BYTES)
          res.setTimeout(0)
          return json(res, 200, await voice.transcribe(principal, conversation, operation, audio, disconnect.signal))
        }
        if (path === '/voice/speak') {
          const { operation, conversation, turn, automatic, locale } = await body(req)
          if (typeof operation !== 'string' || !isId.test(operation) || !locales.includes(locale as Locale) ||
              (automatic !== undefined && typeof automatic !== 'boolean')) throw new CoreError('invalid_request')
          let target: { conversation: string; turn: string; automatic: boolean } | undefined
          if (conversation !== undefined || turn !== undefined) {
            if (typeof conversation !== 'string' || typeof turn !== 'string' || !isId.test(conversation) || !isId.test(turn)) {
              throw new CoreError('invalid_request')
            }
            target = { conversation, turn, automatic: automatic === true }
          } else if (automatic) throw new CoreError('invalid_request')
          res.setTimeout(0)
          const result = await voice.speak(principal, operation, target, locale as Locale, disconnect.signal)
          res.writeHead(200, { 'Content-Type': result.type, 'Content-Length': result.audio.length })
          res.once('close', () => result.audio.fill(0))
          res.end(result.audio)
          return
        }
        throw new CoreError('not_found')
      } finally {
        res.off('close', close)
        res.socket?.setTimeout(SOCKET_IDLE_MS)
      }
    }
    const core = options.core()
    if (url.pathname === API + '/settings/internet' && method === 'PUT') {
      return json(res, 200, core.setInternetPolicy(principal, await body(req)))
    }
    const memoryRoot = API + '/memory'
    if (url.pathname === memoryRoot) {
      if (method === 'GET') {
        const conversation = url.searchParams.get('conversation') ?? undefined
        if (conversation !== undefined && !isId.test(conversation)) throw new CoreError('invalid_request')
        const offset = url.searchParams.get('offset') ?? '0'
        if (!/^\d{1,4}$/u.test(offset)) throw new CoreError('invalid_request')
        return json(res, 200, core.memoryPage(principal, { text: url.searchParams.get('q') ?? '',
          category: url.searchParams.get('category') ?? undefined, offset: Number(offset), conversation }))
      }
      if (method === 'POST') return json(res, 201, core.saveMemory(principal, await body(req)))
    }
    if (url.pathname === memoryRoot + '/export' && method === 'GET') {
      res.setHeader('Content-Disposition', 'attachment; filename="mansur-memory.json"')
      return json(res, 200, core.exportMemory(principal))
    }
    if (url.pathname === memoryRoot + '/policy' && method === 'PUT') {
      return json(res, 200, core.setMemoryPolicy(principal, await body(req)))
    }
    if (url.pathname === memoryRoot + '/onboarding' && method === 'POST') {
      const { text } = await body(req, 74 * 1024)
      if (typeof text !== 'string') throw new CoreError('invalid_request')
      return json(res, 201, core.memoryOnboarding(principal, text))
    }
    if (url.pathname === memoryRoot + '/proposals' && method === 'POST') {
      const { ids, accept, confirmed, sensitiveConfirmed } = await body(req)
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 80 || new Set(ids).size !== ids.length ||
        !ids.every((id) => typeof id === 'string' && isId.test(id)) || typeof accept !== 'boolean') throw new CoreError('invalid_request')
      return json(res, 200, core.resolveMemoryProposals(principal, ids, accept, confirmed === true, sensitiveConfirmed === true))
    }
    const revisions = memoryRevisionsPath.exec(url.pathname)
    if (revisions && method === 'GET') return json(res, 200, core.memoryRevisions(principal, revisions[1]))
    if (url.pathname === memoryRoot + '/command' && method === 'POST') {
      const { text, conversation } = await body(req)
      if (typeof text !== 'string' || text.length > MAX_MESSAGE ||
        (conversation !== undefined && (typeof conversation !== 'string' || !isId.test(conversation)))) {
        throw new CoreError('invalid_request')
      }
      return json(res, 200, core.memoryPreview(principal, text, conversation))
    }
    const memoryEntry = memoryPath.exec(url.pathname)
    if (memoryEntry && method === 'PUT') return json(res, 200, core.saveMemory(principal, await body(req), memoryEntry[1]))
    if (memoryEntry && method === 'DELETE') {
      core.deleteMemory(principal, memoryEntry[1], await body(req))
      res.writeHead(204).end()
      return
    }
    const dialogueMemory = dialogueMemoryPath.exec(url.pathname)
    if (dialogueMemory && method === 'PUT') {
      const { enabled } = await body(req)
      if (typeof enabled !== 'boolean') throw new CoreError('invalid_request')
      return json(res, 200, core.setDialogueMemory(principal, dialogueMemory[1], enabled))
    }
    if (method === 'GET' && url.pathname === API + '/provider') {
      json(res, 200, core.providerStatus(principal))
      return
    }
    if (url.pathname === API + '/settings') {
      if (method === 'GET') return json(res, 200, core.settings(principal))
      if (method === 'PUT') return json(res, 200, core.setLimits(principal, await body(req)))
    }
    if (method === 'PUT' && url.pathname === API + '/settings/reply-profile') {
      return json(res, 200, core.setReplyProfile(principal, await body(req)))
    }
    if (method === 'PUT' && url.pathname === API + '/settings/cloud-consent') {
      return json(res, 200, core.setCloudConsentMode(principal, await body(req)))
    }
    if (method === 'POST' && url.pathname === API + '/billing/reconcile') {
      const { id, costNanos, verified } = await body(req)
      if (typeof id !== 'string' || !isId.test(id) || typeof costNanos !== 'number' || verified !== true) {
        throw new CoreError('invalid_request')
      }
      return json(res, 200, core.reconcile(principal, id, costNanos))
    }
    if (url.pathname === API + '/conversations') {
      if (method === 'GET') {
        json(res, 200, core.list(principal, cursor(url)))
        return
      }
      if (method === 'POST') {
        const empty = !req.headers['content-type'] && !req.headers['transfer-encoding']
          && Number(req.headers['content-length'] ?? '0') === 0
        const values = empty ? {} : await body(req)
        if (values.model !== undefined && typeof values.model !== 'string') throw new CoreError('invalid_request')
        json(res, 201, core.create(principal, values.model, values.cloudConsent === true))
        return
      }
    }
    const consent = consentPath.exec(url.pathname)
    if (consent && method === 'GET') return json(res, 200, core.conversationCloudConsent(principal, consent[1]))
    if (consent && method === 'PUT') {
      const { allowed } = await body(req)
      if (typeof allowed !== 'boolean') throw new CoreError('invalid_request')
      return json(res, 200, core.setConversationCloudConsent(principal, consent[1], allowed))
    }
    const detail = detailPath.exec(url.pathname)
    if (detail && method === 'GET') {
      json(res, 200, core.detail(principal, detail[1], cursor(url)))
      return
    }
    if (detail && method === 'DELETE') {
      core.delete(principal, detail[1])
      res.writeHead(204).end()
      return
    }
    const cancel = cancelPath.exec(url.pathname)
    if (cancel && method === 'POST') {
      core.cancel(principal, cancel[1], cancel[2])
      res.writeHead(204).end()
      return
    }
    const turns = turnsPath.exec(url.pathname)
    if (turns && method === 'POST') {
      const { turnId, text, locale, cloudConsent, continuedFrom, voiceSession, handsFree, voiceTiming, memoryReview, direct, research: rawResearch } = await body(req)
      const research = readResearchInput(rawResearch)
      if (direct !== undefined && direct !== true) throw new CoreError('invalid_request')
      if (rawResearch !== undefined && !research) throw new CoreError('invalid_request')
      if (typeof turnId !== 'string' || !isId.test(turnId) || !locales.includes(locale as Locale)) {
        throw new CoreError('invalid_request')
      }
      if (voiceTiming !== undefined && (!voiceSession || !voiceTiming || typeof voiceTiming !== 'object' || Array.isArray(voiceTiming))) {
        throw new CoreError('invalid_request')
      }
      if (handsFree !== undefined && (typeof handsFree !== 'boolean' || (handsFree && !voiceSession))) {
        throw new CoreError('invalid_request')
      }
      if (memoryReview !== undefined && (memoryReview !== true || continuedFrom !== undefined || voiceSession !== undefined)) {
        throw new CoreError('invalid_request')
      }
      if (voiceSession !== undefined && (typeof voiceSession !== 'string' || !isId.test(voiceSession) || continuedFrom !== undefined)) {
        throw new CoreError('invalid_request')
      }
      if (continuedFrom === undefined) {
        if (typeof text !== 'string' || !text.trim() || text.length > MAX_MESSAGE || text.includes('\u0000')) {
          throw new CoreError('invalid_request')
        }
      } else if (typeof continuedFrom !== 'string' || !isId.test(continuedFrom) || text !== undefined) {
        throw new CoreError('invalid_request')
      }

      // The core owns the generation deadline. The socket idle limit still applies to other routes.
      res.setTimeout(0)
      const disconnect = new AbortController()
      const closed = () => disconnect.abort()
      res.once('close', closed)
      if (res.destroyed) disconnect.abort()
      try {
        await core.run(principal, { conversationId: turns[1], turnId, text: typeof text === 'string' ? text.trim() : '',
          locale: locale as Locale, cloudConsent: cloudConsent === true, continuedFrom, voiceSession, handsFree: handsFree === true,
          voiceTiming: voiceTiming === undefined ? undefined : readVoiceTiming(voiceTiming), memoryReview: memoryReview === true, research, direct: direct === true },
          disconnect.signal, (event) => {
            if (res.destroyed) return
            if (event.type === 'started') {
              res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
            }
            const written = res.write(JSON.stringify(event) + '\n')
            if (!written && event.type === 'delta') return once(res, 'drain', { signal: disconnect.signal }).then(() => {})
          })
        res.end()
      } finally {
        res.off('close', closed)
        res.socket?.setTimeout(SOCKET_IDLE_MS)
      }
      return
    }
    throw new CoreError('not_found')
  }

  return server
}
