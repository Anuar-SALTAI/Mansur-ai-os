import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { Autonomy } from '../server/autonomy/service.ts'
import { day, localStamp, minute } from '../server/autonomy/calendar.ts'
import { BackupService } from '../server/backup/service.ts'
import { MansurCore } from '../server/core.ts'
import { readServiceKeys } from '../server/credentials.ts'
import { HOST, integrationApi } from '../server/http.ts'
import { dataSchemaVersion, initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import type { MeteredProvider } from '../server/providers/model.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { RemoteGateway, remoteOrigin, whatsappAdapter } from '../server/remote/gateway.ts'
import { TelegramChannel } from '../server/remote/telegram.ts'
import { TelegramBotApi, type TelegramTransport, type TelegramUpdate } from '../server/remote/telegram-api.ts'
import { telegramWav } from '../server/remote/telegram-audio.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import { duration } from '../server/voice/audio.ts'
import { defaultAgentPreferences } from '../shared/agents.ts'
import { remoteDefaults, type RemoteFlags } from '../shared/remote.ts'
import { defaultVoice } from '../shared/voice.ts'
import { closeTestServer, tempDirectory, TestMemory } from './fixtures/resources.ts'

const owner = { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' } as const
const uid = owner.userId
const localPassphrase = 'synthetic remote fixture local passphrase'
const site = remoteOrigin('https://mansur.home.arpa')!
const luna = 'gpt-6-luna'
const now = Math.ceil(Date.now() / minute) * minute
const signal = AbortSignal.timeout
// 0.2 s of locally generated synthetic silence, encoded as mono Ogg Opus.
const fakeOpus = 'T2dnUwACAAAAAAAAAAASF3pTAAAAAEbTEoMBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAABIXelMBAAAAI1mfEAE9T3B1c1RhZ3MMAAAATGF2ZjYxLjcuMTAzAQAAAB0AAABlbmNvZGVyPUxhdmM2MS4xOS4xMDEgbGlib3B1c09nZ1MABLgmAAAAAAAAEhd6UwIAAAChdwMPCwMDAwMDAwMDAwMD+P/++P/++P/++P/++P/++P/++P/++P/++P/++P/++P/+'
const android = (gateway: RemoteGateway, capabilities: Partial<RemoteFlags> = {}) => gateway.manage({
  action: 'pair', password: localPassphrase, pairing: { channel: 'android', label: 'Fixture Android', flags: { ...remoteDefaults, ...capabilities } },
}).code!
const toHeader = (key: string) => 'Bearer ' + key

function createCore(db: TestMemory, provider?: MeteredProvider) {
  const router = new ModelRouter(new MockProvider(), provider ? [{ id: luna, provider: 'openai', client: provider }] : [])
  return new MansurCore(db, router)
}

function telegramFixture(db: TestMemory, core = createCore(db), options: Partial<RemoteFlags> = {}, model = 'mock') {
  const conversation = core.create(owner, model, model !== 'mock').id
  const gateway = new RemoteGateway(db, localPassphrase, site, true, () => now)
  const code = gateway.manage({ action: 'pair', password: localPassphrase, pairing: {
    channel: 'telegram', label: 'Fixture Telegram', conversation, flags: { ...remoteDefaults, ...options },
  } }).code!
  const user = 112_250
  const sent: string[] = []
  const audio: string[] = []
  let downloads = 0
  const transport: TelegramTransport = {
    async poll() { return [] }, async send(chat, text) { assert.equal(chat, user); sent.push(text) },
    async download() { downloads++; return { bytes: Buffer.from(fakeOpus, 'base64') } },
    async speak(chat, value) { assert.equal(chat, user); audio.push(value.type) },
  }
  const voice = new VoiceSessionManager(db, {})
  const createChannel = () => new TelegramChannel({ gateway, memory: db, core, voice, wire: transport, now: () => now })
  const channel = createChannel()
  const update = (id: number, text?: string, msg: NonNullable<TelegramUpdate['message']> = {}) => ({
    update_id: id, message: { date: now / 1000, text, from: { id: user }, chat: { id: user, type: 'private' }, ...msg },
  })
  const send = (id: number, text?: string, msg?: NonNullable<TelegramUpdate['message']>) => channel.accept(update(id, text, msg), signal(5000))
  const approve = () => gateway.manage({ action: 'confirmTelegram', password: localPassphrase, user, chat: user })
  const bind = async () => { await send(1, '/link ' + code); approve() }
  return { conversation, gateway, user, code, sent, audio, voice, channel, createChannel, update, send, approve, bind, downloads: () => downloads }
}

test('Android pairing is local-password protected, single-use, restartable and immediately revoked', () => {
  using db = new TestMemory(':memory:')
  let clock = now
  const gateway = new RemoteGateway(db, localPassphrase, site, false, () => clock)
  assert.throws(() => gateway.manage({ action: 'pair', password: 'bad' }), { code: 'unauthorized' })
  assert.throws(() => gateway.login('bad'), { code: 'unauthorized' })
  assert.throws(() => remoteOrigin('http://mansur.home.arpa'), { code: 'invalid_request' })
  assert.throws(() => remoteOrigin('https://203.0.113.40'), { code: 'invalid_request' })
  assert.equal(remoteOrigin('https://100.73.50.24:9443')?.hostname, '100.73.50.24')
  const expired = android(gateway)
  clock += 301_000
  assert.throws(() => gateway.login(expired), { code: 'unauthorized' })
  const ticket = android(gateway)
  const login = gateway.login(ticket)
  assert.equal(gateway.authenticate(toHeader(login.token))?.channel, 'remote-web')
  assert.throws(() => gateway.login(ticket), { code: 'unauthorized' })
  const restarted = new RemoteGateway(db, localPassphrase, site, false, () => clock)
  assert.equal(restarted.authenticate(toHeader(login.token)), undefined)
  const next = restarted.login('', login.credential)
  const principal = restarted.authenticate(toHeader(next.token))!
  assert.equal(principal.channel, 'remote-web')
  assert.equal(principal.signal.aborted, false)
  for (let i = 0; i < 8; i++) assert.throws(() => restarted.login('wrong'), { code: 'unauthorized' })
  assert.throws(() => restarted.login('wrong'), { code: 'login_limited' })
  restarted.manage({ action: 'revoke', id: principal.deviceId, password: localPassphrase })
  assert.equal(principal.signal.aborted, true)
  assert.equal(restarted.authenticate(toHeader(next.token)), undefined)
})

test('gateway requires a loopback TLS terminator, exact origin, secure device cookie and a narrow route set', async () => {
  using db = new TestMemory(':memory:')
  const core = createCore(db)
  const voice = new VoiceSessionManager(db, {})
  const gateway = new RemoteGateway(db, localPassphrase, site)
  const server = integrationApi({ core: () => core, voice: () => voice, password: localPassphrase, gateway: () => gateway, remote: true })
  try {
    server.listen(0, HOST)
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const url = 'http://' + HOST + ':' + address.port + '/api/v1'
    const headers = { Host: site.host, 'X-Forwarded-Proto': 'https', Origin: site.origin, 'Content-Type': 'application/json' }
    const api = (path: string, method = 'GET', body?: unknown, more?: Record<string, string>) =>
      new Promise<Response>((resolve, reject) => {
        const req = httpRequest(url + path, { method, headers: { ...headers, ...more } }, async (res) => {
          const chunks: Buffer[] = []
          for await (const chunk of res) chunks.push(Buffer.from(chunk))
          const responseHeaders = new Headers()
          for (const [key, val] of Object.entries(res.headers))
            if (val !== undefined) responseHeaders.set(key, Array.isArray(val) ? val.join(', ') : val)
          resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: responseHeaders }))
        })
        req.once('error', reject)
        req.end(body ? JSON.stringify(body) : undefined)
      })
    assert.equal((await api('/settings', 'GET', undefined, { 'X-Forwarded-Proto': 'http' })).status, 403)
    assert.equal((await api('/session', 'POST', { password: 'bad' }, { Origin: 'https://other.home.arpa' })).status, 403)
    assert.equal((await api('/settings')).status, 401)
    assert.equal((await api('/session', 'POST', { password: localPassphrase })).status, 401)
    const linked = await api('/session', 'POST', { password: android(gateway) })
    assert.equal(linked.status, 201, await linked.clone().text())
    const cookie = linked.headers.get('set-cookie')
    assert.match(cookie ?? '', /^__Host-mansur-device=[A-Za-z0-9_-]+; Secure; HttpOnly; SameSite=Strict; Path=\//u)
    const { token } = await linked.json() as { token: string }
    const auth = { Authorization: toHeader(token) }
    assert.equal((await api('/settings', 'GET', undefined, auth)).status, 200)
    assert.equal((await api('/settings', 'PUT', { requestCents: 999 }, auth)).status, 403)
    assert.equal((await api('/remote', 'POST', { password: localPassphrase }, auth)).status, 403)
    assert.equal((await api('/backup', 'GET', undefined, auth)).status, 403)
    assert.equal((await api('/memory/export', 'GET', undefined, auth)).status, 403)
    assert.equal((await api('/agents/control', 'POST', { action: 'resume', confirmed: true }, auth)).status, 403)
    assert.equal((await api('/voice/settings', 'GET', undefined, auth)).status, 403)
    assert.equal((await api('/agent-factory', 'GET', undefined, auth)).status, 200)
    assert.equal((await api('/agent-factory/proposals', 'POST', { specialization: 'Аналитик учебных примеров', locale: 'ru' }, auth)).status, 200)
    assert.equal(core.factory.view(owner).proposals.length, 1)
    assert.equal((await api('/agent-factory/manage', 'POST', { action: 'approve', confirmed: true }, auth)).status, 403)
    assert.equal((await api('/agent-factory/agents/master', 'GET', undefined, auth)).status, 403)
    assert.equal((await api('/remote/logout', 'POST', undefined, { ...auth, Cookie: cookie!.split(';')[0] })).status, 204)
    assert.equal((await api('/settings', 'GET', undefined, auth)).status, 401)
    assert.equal((await api('/session', 'POST', { password: '' }, { Cookie: cookie!.split(';')[0] })).status, 401)
  } finally { await closeTestServer(server); await core.stop() }
})

test('Telegram binds only the private immutable IDs after local confirmation and deduplicates commands after restart', async () => {
  using db = new TestMemory(':memory:')
  const core = createCore(db)
  const fixture = telegramFixture(db, core)
  const { channel, send, approve, code, conversation, gateway, sent, update, createChannel } = fixture
  await send(1, '/link ' + code, { chat: { id: fixture.user, type: 'group' } })
  assert.equal(gateway.view().candidate, undefined)
  await send(2, '/link ' + code)
  assert.equal(gateway.view().candidate?.user, fixture.user)
  await send(3, 'До подтверждения')
  assert.equal(db.detail(uid, conversation)?.turns.length, 0)
  approve()
  await send(4, 'Сообщение постороннего', { from: { id: 99 } })
  await send(5, 'Пересланная команда', { forward_origin: {} })
  await send(6, 'Привет, Мансур')
  await channel.idle()
  assert.equal(db.detail(uid, conversation)?.turns.length, 1)
  assert.match(sent.at(-1) ?? '', /Результат сохранён/)
  const other = createChannel()
  await other.accept(update(6, 'Привет, Мансур'), signal(1000))
  await other.idle()
  assert.equal(db.detail(uid, conversation)?.turns.length, 1)
  assert.equal(db.remote.offset(now), 7)
  await send(7, 'Күн сайын сағат 09:00-де мемлекеттік сатып алуды зерттеп, есеп дайында')
  await channel.idle()
  assert.equal(db.detail(uid, conversation)?.turns.at(-1)?.scheduleDraft?.recurrence, 'daily')
  assert.equal(core.autonomy.view(owner).schedules.length, 0)
  assert.match(sent.at(-1) ?? '', /Кесте жобасы/)
})

test('linked Telegram owners can propose a specialist through dialogue, with no local approval or duplicate proposal', async () => {
  using db = new TestMemory(':memory:')
  const core = createCore(db)
  const fixture = telegramFixture(db, core, { shareResults: true })
  await fixture.bind()
  await fixture.send(2, 'Мансұр, агент ұсын: Қойма талдаушысы')
  await fixture.channel.idle()
  assert.match(fixture.sent.at(-1) ?? '', /Ұсыныс Agent Factory бөлімінде сақталды/u)
  await fixture.send(2, 'Мансұр, агент ұсын: Қойма талдаушысы')
  await fixture.channel.idle()
  assert.equal(core.factory.view(owner).proposals.length, 1)
  assert.equal(core.factory.view(owner).agents.length, 3)
})

test('Telegram audio uses a bounded Ogg-to-WAV conversion, existing STT/TTS and at-most-once delivery', async () => {
  using db = new TestMemory(':memory:')
  db.setVoiceSettings(uid, { ...defaultVoice, enabled: true, autoplay: true })
  const f = telegramFixture(db, createCore(db), { voice: true, shareResults: true })
  await f.bind()
  const wav = await telegramWav(Buffer.from(fakeOpus, 'base64'), signal(1000))
  assert.equal(duration(wav), 0.2)
  await assert.rejects(telegramWav(Buffer.alloc(160), signal(1000)), { stage: 'ogg', code: 'ogg_capture' })
  await f.send(2, undefined, { voice: { file_id: 'fixture-audio', duration: 1 } })
  await f.channel.idle()
  await f.send(2, undefined, { voice: { file_id: 'fixture-audio', duration: 1 } })
  assert.equal(f.downloads(), 1)
  assert.equal(f.audio.length, 1, JSON.stringify(f.sent))
  const turn = db.detail(uid, f.conversation)?.turns[0]
  assert.ok(turn?.originalTranscript)
  assert.equal(db.billing.report(uid).month.costNanos, 0)
  await f.send(3, undefined, { voice: { file_id: 'fixture-audio', duration: 26 } })
  await f.channel.idle()
  assert.equal(f.downloads(), 1)
})

test('Telegram notifications remain private, survive restart cursors and do not resend the same event', async () => {
  using db = new TestMemory(':memory:')
  const core = createCore(db)
  const f = telegramFixture(db, core, { notify: true })
  await f.bind()
  let clock = now
  const scheduler = new Autonomy(db, core.agents, undefined, () => clock)
  scheduler.save(owner, { conversation: f.conversation, goal: 'Synthetic private report title', locale: 'ru',
    recurrence: 'once', firstLocal: localStamp(now + minute), expiresLocal: localStamp(now + day), priority: 0,
    sources: [], condition: '', models: defaultAgentPreferences.models, cloud: false, budgetCents: 0, totalCents: 0, confirmed: true })
  clock += minute
  scheduler.tick()
  await core.agents.waitFor(scheduler.view(owner).runs[0].id)
  scheduler.tick()
  await f.channel.flush(signal(1000))
  await f.createChannel().flush(signal(1000))
  assert.equal(f.sent.filter((part) => part.includes('Отчёт готов')).length, 1)
  assert.ok(f.sent.every((part) => !part.includes('Synthetic private report title')))
})

test('Telegram returns an authorized agent report and retrieves it without a second execution', async () => {
  using db = new TestMemory(':memory:')
  const core = createCore(db)
  const f = telegramFixture(db, core, { shareResults: true })
  await f.bind()
  await f.send(2, '/agent Проверь условный архив')
  await f.channel.idle()
  await f.send(3, '/report')
  assert.match(f.sent.at(-1) ?? '', /Проверяемых сведений/)
  assert.equal(core.agents.view(owner).tasks.length, 1)
  assert.equal(db.billing.report(uid).month.costNanos, 0)
})

test('live Telegram cancel and emergency stop interrupt real pipeline stages with unknown charges reserved', async () => {
  for (const command of ['/cancel', '/stop', '/budget']) {
    using db = new TestMemory(':memory:')
    const entered = Promise.withResolvers<void>()
    let dispatched = 0
    const provider: MeteredProvider = { async countInput() { return 90 }, async *stream(request) {
      dispatched++
      entered.resolve()
      await delay(30_000, undefined, { signal: request.signal })
      yield '{}'
    } }
    const core = createCore(db, provider)
    db.setCloudConsentMode(uid, 'always')
    core.agents.savePreferences(owner, { ...defaultAgentPreferences, confirmed: true, budgetCents: 5,
      models: { master: luna, researcher: luna, reviewer: luna } })
    const f = telegramFixture(db, core, { cloud: true }, luna)
    await f.bind()
    if (command === '/budget') db.billing.setLimits(uid, { requestCents: 5, dayCents: 0, monthCents: 100 })
    await f.send(2, '/agent Проверь условный архив')
    if (command !== '/budget') {
      await entered.promise
      await f.send(3, command)
    }
    await f.channel.idle()
    const task = core.agents.detail(owner, core.agents.view(owner).tasks[0].id)
    if (command === '/budget') {
      assert.equal(task.error, 'budget_limit')
      assert.equal(dispatched, 0)
      assert.match(f.sent.at(-1) ?? '', /бюджетом/)
    } else {
      assert.equal(task.state, 'cancelled')
      assert.equal(task.cost.spent, 0)
      assert.ok(task.cost.held > 0)
      assert.equal(core.agents.view(owner).halted, command === '/stop')
      assert.equal(dispatched, 1)
    }
  }
})

test('official Telegram transport pins origin, rejects redirect or foreign file path, and keeps tokens out of public failures', async () => {
  const credential = '001122:' + 'fixture_transport_'.repeat(3)
  assert.deepEqual(await readServiceKeys(Readable.from([Buffer.from(credential)]), 1, true), [credential])
  const wire = new TelegramBotApi(credential, async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.telegram.org')
    assert.equal(init?.redirect, 'error')
    if (url.pathname.endsWith('/getUpdates')) {
      assert.equal(JSON.parse(String(init?.body)).timeout, 12)
      return new Response(JSON.stringify({ ok: true, result: [] }))
    }
    return new Response(JSON.stringify({ ok: true, result: { file_path: 'https://other.example/file.ogg' } }))
  })
  assert.deepEqual(await wire.poll(500, signal(1000)), [])
  await assert.rejects(wire.download('test-id', signal(1000)), { code: 'voice_audio' })
  const failing = new TelegramBotApi(credential, async () => { throw new Error(credential) })
  await assert.rejects(failing.poll(undefined, signal(1000)), { message: 'provider_connection' })
  whatsappAdapter.start()
  await assert.rejects(whatsappAdapter.accept({ synthetic: true }, signal(1000)), { code: 'forbidden' })
  await whatsappAdapter.stop()
})

test('ordinary update reopens existing schema 15 with Telegram linkage, permissions, history and polling offset intact', async () => {
  using temp = tempDirectory('mansur-telegram-update-')
  const database = join(temp.path, 'mansur.sqlite')
  { using sqlite = new DatabaseSync(database); initializeSchema(sqlite, 0, 15) }
  const flags = { ...remoteDefaults, voice: true, shareResults: true, notify: true }
  let conversation: string
  let user: number
  let device: string | undefined
  {
    using old = new TestMemory(database)
    const f = telegramFixture(old, createCore(old), flags)
    await f.bind()
    await f.send(2, 'Сохранённый диалог')
    await f.channel.idle()
    conversation = f.conversation
    user = f.user
    device = f.gateway.telegramPrincipal(user, user)?.device.id
    assert.ok(device)
  }
  using reopened = new TestMemory(database)
  const gateway = new RemoteGateway(reopened, localPassphrase, site, true, () => now)
  const bound = gateway.telegramPrincipal(user, user)
  assert.equal(bound?.device.id, device)
  assert.deepEqual(bound?.device.flags, flags)
  assert.equal(bound?.conversation, conversation)
  assert.equal(gateway.view().candidate, undefined)
  assert.equal(reopened.remote.offset(now), 3)
  assert.equal(reopened.detail(uid, conversation)?.turns[0].input, 'Сохранённый диалог')
  const sent: string[] = []
  const wire: TelegramTransport = {
    async poll() { return [] }, async send(chat, message) { assert.equal(chat, user); sent.push(message) },
    async download() { assert.fail('Unexpected download') }, async speak() { assert.fail('Unexpected audio') },
  }
  const channel = new TelegramChannel({ gateway, memory: reopened, core: createCore(reopened), voice: new VoiceSessionManager(reopened), wire, now: () => now })
  await channel.accept({ update_id: 3, message: { date: now / 1000, from: { id: user }, chat: { id: user, type: 'private' }, text: '/status' } }, signal(1000))
  assert.match(sent[0], /Агенты · доступны/u)
})

test('schema 14 upgrades and encrypted archives omit trust, sessions, bindings and delivery offsets', async () => {
  using temp = tempDirectory('mansur-remote-restore-')
  const backup = await BackupService.open(temp.path)
  try {
    { using old = new DatabaseSync(backup.database); initializeSchema(old, 0, 14) }
    let conversation = ''
    let credential: string | undefined
    {
      using db = new TestMemory(backup.database)
      const f = telegramFixture(db, createCore(db), { notify: true })
      conversation = f.conversation
      await f.bind()
      credential = f.gateway.login(android(f.gateway)).credential
      assert.equal(f.gateway.view().devices.length, 2)
    }
    { using sql = new DatabaseSync(backup.database); assert.equal(sql.prepare('PRAGMA user_version').get()?.user_version, dataSchemaVersion) }
    const phrase = 'fixture remote backup phrase'
    backup.unlock(phrase)
    const archive = await backup.call({ action: 'create', targets: ['local'] })
    assert.ok('report' in archive)
    const id = archive.report.locations[0].archives[0].id
    const preview = await backup.call({ action: 'prepare', target: 'local', id, passphrase: phrase })
    assert.ok('ticket' in preview)
    await backup.call({ action: 'restore', ticket: preview.ticket, confirmed: true })
    await backup.installConfirmed()
    using restored = new TestMemory(backup.database)
    const gateway = new RemoteGateway(restored, localPassphrase, site, true)
    assert.equal(gateway.view().devices.length, 0)
    assert.throws(() => gateway.login('', credential), { code: 'unauthorized' })
    assert.equal(restored.remote.offset(now), undefined)
    assert.ok(restored.find(uid, conversation))
    assert.ok(restored.billing.recoveryStatus())
  } finally { await backup.close() }
})
