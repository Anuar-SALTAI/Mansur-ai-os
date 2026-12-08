import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { API, type Conversation, type ConversationDetail } from '../shared/protocol.ts'
import { defaultVoice, MAX_RECORD_BYTES, pcmWave, SAMPLE_RATE, type VoiceReport } from '../shared/voice.ts'
import type { Principal } from '../server/access.ts'
import { MansurCore } from '../server/core.ts'
import { HOST, integrationApi } from '../server/http.ts'
import { Memory } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { AzureSpeech, OpenAITranscription, VoiceProviderError } from '../server/voice/providers.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import { azureRate, openaiNanosPerSecond, voiceReservation } from '../server/voice/tariffs.ts'
import { duration } from '../server/voice/audio.ts'
import { spokenText } from '../server/voice/text.ts'

import { TestMemory, tempDirectory } from './fixtures/resources.ts'
const owner: Principal = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' }
const sourceText = 'Микрофон сынағы. Проверка микрофона.'
const wave = (seconds = 1) => Buffer.from(pcmWave(new Int16Array(seconds * SAMPLE_RATE).fill(120)))
const never = new AbortController().signal
const dummyValue = 'synthetic-fixture-value'

test('loopback voice API only records on demand, returns an editable draft, and uses the current text history', async (t) => {
  const memory = new Memory(':memory:')
  const manager = new VoiceSessionManager(memory)
  const core = new MansurCore(memory, new ModelRouter(new MockProvider()))
  const audit: string[] = []
  const server = integrationApi({ core: () => core, voice: () => manager, password: dummyValue, audit: (event) => audit.push(event) })
  server.listen(0, HOST)
  await once(server, 'listening')
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    await manager.stop()
    memory.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://${HOST}:${address.port}`
  let token = ''
  function call(path: string, method = 'GET', body?: unknown, from = origin, authenticated = true) {
    const headers = new Headers({ Origin: from })
    if (token && authenticated) headers.set('Authorization', `Bearer ${token}`)
    if (body !== undefined) headers.set('Content-Type', Buffer.isBuffer(body) ? 'audio/wav' : 'application/json')
    return fetch(origin + API + path, { headers, method,
      body: Buffer.isBuffer(body) ? new Uint8Array(body) : body === undefined ? undefined : JSON.stringify(body) })
  }
  async function status(response: Promise<Response>, expected: number) {
    const result = await response
    assert.equal(result.status, expected, result.status === expected ? undefined : await result.text())
    return result
  }
  const signedIn = await status(call('/session', 'POST', { password: dummyValue }), 201)
  token = (await signedIn.json() as { token: string }).token
  const thread = (await (await status(call('/conversations', 'POST'), 201)).json() as Conversation).id
  const other = (await (await status(call('/conversations', 'POST'), 201)).json() as Conversation).id
  const operation = randomUUID()
  const transcribe = `/voice/transcribe?conversation=${thread}&operation=${operation}`
  await status(call(transcribe, 'POST', wave(), origin, false), 401)
  await status(call(transcribe, 'POST', wave(), 'https://example.invalid'), 403)
  await status(call(transcribe, 'POST', wave()), 403)
  await status(call('/voice/settings', 'PUT', { ...defaultVoice, enabled: true, autoplay: true }), 200)
  await status(call(transcribe, 'POST', Buffer.alloc(MAX_RECORD_BYTES + 1)), 413)
  await status(call(transcribe, 'POST', Buffer.alloc(100)), 400)
  const response = await status(call(transcribe, 'POST', wave()), 200)
  const decoded = await response.json() as { session: string; text: string; languages: string[] }
  assert.equal(decoded.session, operation)
  assert.deepEqual(decoded.languages, ['kk', 'ru'])
  assert.match(decoded.text, /Сәлем/)
  assert.equal((await (await call(`/conversations/${thread}`)).json() as ConversationDetail).turns.length, 0)
  await status(call(transcribe, 'POST', wave()), 409)
  const text = 'Отредактированный голосовой черновик.'
  const turnId = randomUUID()
  const turn = { turnId, text, locale: 'ru', voiceSession: operation }
  await status(call(`/conversations/${other}/turns`, 'POST', turn), 409)
  const stream = await status(call(`/conversations/${thread}/turns`, 'POST', turn), 200)
  assert.match(await stream.text(), /"status":"completed"/)
  await status(call(`/conversations/${thread}/turns`, 'POST', { ...turn, turnId: randomUUID() }), 409)
  const detail = await (await call(`/conversations/${thread}`)).json() as ConversationDetail
  assert.equal(detail.turns[0].input, text)
  assert.equal(detail.turns[0].originalTranscript, decoded.text)
  const synthesis = { operation: randomUUID(), conversation: thread, turn: turnId, locale: 'ru', automatic: true }
  const audio = await status(call('/voice/speak', 'POST', synthesis), 200)
  assert.equal(audio.headers.get('content-type'), 'audio/wav')
  assert.equal(audio.headers.get('cache-control'), 'no-store')
  assert.equal(duration(Buffer.from(await audio.arrayBuffer())), 2)
  await status(call('/voice/speak', 'POST', { ...synthesis, operation: randomUUID() }), 409)
  await (await status(call('/voice/speak', 'POST', { ...synthesis, operation: randomUUID(), automatic: false }), 200)).arrayBuffer()
  const report = await (await call('/voice/settings')).json() as VoiceReport
  assert.ok(Object.values(report.costs).every((cost) => cost.month === 0 && cost.reserved === 0))
  assert.deepEqual(audit, ['login_ok'])
  const partial = request(`${origin}${API}/voice/transcribe?conversation=${thread}&operation=${randomUUID()}`, {
    method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'audio/wav' },
  })
  partial.on('error', () => {})
  partial.write(Buffer.from('RIFF'))
  partial.destroy()
})

test('cloud adapters pin their endpoint, handle language and synthesize only normalized reply text', async () => {
  const calls: FormData[] = []
  const stt = new OpenAITranscription(dummyValue, async (url, init) => {
    if (String(url) === 'data:,') return new Response('')
    assert.equal(String(url), 'https://api.openai.com/v1/audio/transcriptions')
    assert.equal(init?.redirect, 'error')
    assert.ok(init?.body instanceof FormData)
    calls.push(init.body)
    assert.equal(init.body.get('model'), 'gpt-transcribe')
    assert.equal((init.body.get('file') as File).size, wave().length)
    return Response.json({ text: sourceText, languages: [{ code: 'kk' }, { code: 'ru' }, { code: 'en' }],
      usage: { type: 'duration', seconds: 1 } })
  })
  assert.deepEqual(await stt.transcribe(wave(), 'auto', never), { text: sourceText, languages: ['kk', 'ru'], billedSeconds: 1 })
  await stt.transcribe(wave(), 'ru', never)
  assert.deepEqual([...calls[0].values()].filter((value) => value === 'kk' || value === 'ru'), ['kk', 'ru'])
  assert.equal(calls[1].get('language'), 'ru')
  const normalized = spokenText('# Сәлем!\n\n- **1 250 KZT** & 15 USD\n\n[Ақпарат](https://example.invalid)\n\n```sh\nexample\n```\n\n<script>ignored()</script>', 'kk')
  assert.match(normalized, /Сәлем!.*1 250 теңге & 15 АҚШ доллары.*Ақпарат/)
  assert.doesNotMatch(normalized, /example|script|\*|#/)
  const tts = new AzureSpeech(dummyValue, async (url, init) => {
    assert.equal(String(url), 'https://eastus.tts.speech.microsoft.com/cognitiveservices/v1')
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init.headers).get('Ocp-Apim-Subscription-Key'), dummyValue)
    assert.match(String(init.body), /xml:lang="kk-KZ".*kk-KZ-DauletNeural.*1 250 теңге &amp; 15 АҚШ доллары/)
    return new Response(new Uint8Array([0xff, 0xfb]), { headers: { 'Content-Type': 'audio/mpeg' } })
  })
  const audio = await tts.speak(normalized, 'kk-KZ-DauletNeural', never)
  assert.equal(audio.type, 'audio/mpeg')
  assert.equal(audio.audio.length, 2)
  const refused = new AzureSpeech(dummyValue, async () => new Response(null, { status: 401 }))
  await assert.rejects(refused.speak('Текст', 'ru-RU-DmitryNeural', never), { code: 'provider_auth', rejected: true })
  let failedCalls = 0
  const disconnected = new OpenAITranscription(dummyValue, async (url) => {
    if (String(url) === 'data:,') return new Response('')
    assert.equal(String(url), 'https://api.openai.com/v1/audio/transcriptions')
    failedCalls++
    throw new TypeError('synthetic disconnect')
  })
  await assert.rejects(disconnected.transcribe(wave(), 'kk', never), { code: 'provider_connection' })
  assert.equal(failedCalls, 1)
})

test('voice consent is independent from text, and revocation aborts an active cloud stage with its reserve intact', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  memory.setCloudConsentMode(owner.userId, 'always')
  const thread = memory.create(owner.userId, 'mock').id
  const started = Promise.withResolvers<void>()
  let calls = 0
  const manager = new VoiceSessionManager(memory, { stt: {
    async transcribe(_wav, _language, signal) {
      calls++
      started.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  } })
  const settings = { ...defaultVoice, enabled: true, stt: 'openai' } as const
  manager.update(owner, settings)
  const blockedAudio = wave()
  await assert.rejects(manager.transcribe(owner, thread, randomUUID(), blockedAudio, never), { code: 'voice_consent' })
  assert.ok(blockedAudio.every((byte) => byte === 0))
  assert.equal(calls, 0)
  manager.update(owner, { ...settings, audioConsent: true })
  const operation = randomUUID()
  const ongoingAudio = wave()
  const active = manager.transcribe(owner, thread, operation, ongoingAudio, never)
  const rejected = assert.rejects(active, { code: 'voice_consent' })
  await started.promise
  await assert.rejects(manager.transcribe(owner, thread, randomUUID(), wave(), never), { code: 'busy' })
  assert.equal(manager.report(owner).costs.stt.reserved, openaiNanosPerSecond)
  manager.update(owner, settings)
  await rejected
  assert.ok(ongoingAudio.every((byte) => byte === 0))
  assert.equal(manager.report(owner).costs.stt.reserved, openaiNanosPerSecond)
  manager.update(owner, { ...settings, audioConsent: true })
  await assert.rejects(manager.transcribe(owner, thread, operation, wave(), never), { code: 'conflict' })
  assert.equal(calls, 1)
})

test('STT, text and TTS share an atomic per-request budget and contribute separate amounts to the same UTC budgets', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const thread = memory.create(owner.userId, 'gpt-6-luna').id
  memory.setCloudConsentMode(owner.userId, 'always')
  const price = azureRate('15')
  assert.equal(price, 15_000)
  assert.equal(azureRate('14'), undefined)
  let ttsCalls = 0
  const manager = new VoiceSessionManager(memory, {
    stt: { async transcribe() { return { text: sourceText, languages: ['kk', 'ru'], billedSeconds: 1 } } },
    tts: { nanosPerCharacter: price!, provider: { async speak() {
      ttsCalls++
      return { audio: wave(), type: 'audio/wav' }
    } } },
  })
  const settings = { ...defaultVoice, enabled: true, stt: 'openai', tts: 'azure', audioConsent: true, autoplay: true } as const
  manager.update(owner, settings)
  const session = randomUUID()
  await manager.transcribe(owner, thread, session, wave(), never)
  const turn = randomUUID()
  memory.start(owner.userId, thread, turn, sourceText, 'ru', 'test', { voiceSession: session,
    reservation: { model: 'gpt-6-luna', tariffVersion: 'synthetic', maxNanos: 49_900_000, openedAt: Date.now() } })
  memory.finish(thread, turn, 'Мансұр. 1250 KZT.', 'completed', null, { costNanos: 49_900_000 })
  const target = { conversation: thread, turn, automatic: true }
  await assert.rejects(manager.speak(owner, randomUUID(), target, 'ru', never), { code: 'voice_consent' })
  manager.update(owner, { ...settings, synthesisConsent: true })
  const operation = randomUUID()
  await assert.rejects(manager.speak(owner, operation, target, 'ru', never), { code: 'budget_limit' })
  assert.equal(ttsCalls, 0)
  memory.billing.setLimits(owner.userId, { requestCents: 6, dayCents: 100, monthCents: 500 })
  await manager.speak(owner, operation, target, 'ru', never)
  await assert.rejects(manager.speak(owner, randomUUID(), target, 'ru', never), { code: 'conflict' })
  assert.equal(ttsCalls, 1)
  const costs = manager.report(owner).costs
  assert.equal(costs.stt.day, 75_000)
  assert.equal(costs.text.day, 49_900_000)
  assert.ok(costs.tts.day > 0)
  const total = costs.stt.day + costs.text.day + costs.tts.day
  assert.equal(memory.billing.report(owner.userId).month.costNanos, total)
  memory.billing.setLimits(owner.userId, { requestCents: 6, dayCents: 5, monthCents: 500 })
  await assert.rejects(manager.transcribe(owner, thread, randomUUID(), wave(), never), { code: 'budget_limit' })
  memory.billing.setLimits(owner.userId, { requestCents: 6, dayCents: 100, monthCents: 5 })
  await assert.rejects(manager.transcribe(owner, thread, randomUUID(), wave(), never), { code: 'budget_limit' })
})

test('provider network uncertainty survives restart, known auth rejection releases reserve', async () => {
  using directory = tempDirectory('mansur-voice-')
  const filename = join(directory.path, 'test.sqlite')
  const settings = { ...defaultVoice, enabled: true, stt: 'openai', audioConsent: true } as const
  {
    using memory = new TestMemory(filename)
    const thread = memory.create(owner.userId, 'mock').id
    const manager = new VoiceSessionManager(memory, {
      stt: { async transcribe(_wav, language) {
        if (language === 'ru') throw new VoiceProviderError('provider_auth', true)
        throw new VoiceProviderError('provider_connection')
      } },
    })
    manager.update(owner, { ...settings, language: 'ru' })
    await assert.rejects(manager.transcribe(owner, thread, randomUUID(), wave(), never), { code: 'provider_auth' })
    assert.equal(manager.report(owner).costs.stt.reserved, 0)
    manager.update(owner, settings)
    await assert.rejects(manager.transcribe(owner, thread, randomUUID(), wave(), never), { code: 'provider_connection' })
    const id = randomUUID()
    memory.beginVoiceOperation(owner.userId, thread, id, 'stt', true, null,
      voiceReservation('stt', id, 2 * openaiNanosPerSecond, 'synthetic-crash'))
  }

  using reopened = new TestMemory(filename)
  reopened.recoverInterrupted()
  assert.deepEqual(reopened.voiceSettings(owner.userId), settings)
  assert.equal(reopened.billing.voiceCosts(owner.userId).stt.reserved, 3 * openaiNanosPerSecond)
  const pending = reopened.billing.report(owner.userId).pending
  assert.equal(pending.length, 2)
  reopened.billing.reconcile(owner.userId, pending[0].id, openaiNanosPerSecond)
  assert.equal(reopened.billing.voiceCosts(owner.userId).stt.day, openaiNanosPerSecond)
  assert.equal(reopened.billing.voiceCosts(owner.userId).stt.reserved, 2 * openaiNanosPerSecond)
})

test('migration upgrades the v0.2 schema without loss of text, settings or confirmed charges', () => {
  using directory = tempDirectory('mansur-voice-migrate-')
  const filename = join(directory.path, 'test.sqlite')
  let thread: string
  {
    using baseline = new TestMemory(filename)
    thread = baseline.create(owner.userId, 'gpt-6-luna').id
    const turn = randomUUID()
    baseline.setCloudConsentMode(owner.userId, 'always')
    baseline.setReplyProfile(owner.userId, 'detailed')
    baseline.billing.setLimits(owner.userId, { requestCents: 7, dayCents: 120, monthCents: 600 })
    baseline.start(owner.userId, thread, turn, 'Ескі мәтін.', 'kk', 'v0.2', {
      reservation: { model: 'gpt-6-luna', tariffVersion: 'synthetic-v02', maxNanos: 2_000_000, openedAt: Date.now() },
    })
    baseline.finish(thread, turn, 'Жауап сақталды.', 'completed', null, {
      costNanos: 100_000, usage: { input: 20, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 10, reasoning: 2 },
    })
  }

  {
    using old = new DatabaseSync(filename)
    old.exec(`DROP TABLE research_learning_transfers; DROP TABLE research_learning; DROP TABLE research_fts; DROP TABLE research_passages; DROP TABLE research_documents; DROP TABLE research_failures; DROP TABLE accountability_reports; DROP TABLE accountability_preferences; DROP TABLE accountability_workflows; DROP TABLE accountability_decisions; DROP TABLE accountability_proposals; DROP TABLE accountability_incidents; DROP TABLE academy_operations; DROP TABLE academy_grants; DROP TABLE academy_runs; DROP TABLE academy_corpora; DROP TABLE academy_materials; DROP TABLE academy_events; DROP TABLE academy_programs; DROP TABLE factory_trials; DROP TABLE factory_versions; DROP TABLE factory_agents; DROP TABLE factory_proposals; DROP TABLE factory_events; DROP TABLE remote_deliveries; DROP TABLE remote_updates; DROP TABLE remote_poll; DROP TABLE remote_devices; DROP TABLE autonomy_notices; DROP TABLE autonomy_observations; DROP TABLE autonomy_runs; DROP TABLE autonomy_schedules; ALTER TABLE turns DROP COLUMN schedule_draft; DROP TABLE agent_preferences; ALTER TABLE turns DROP COLUMN agent_task_id; ALTER TABLE turns DROP COLUMN agent_proposal;
      DROP TABLE agent_audit; DROP TABLE agent_memory_refs; DROP TABLE agent_evidence; DROP TABLE agent_operations; DROP TABLE agent_assignments; DROP TABLE agent_tasks; DROP TABLE agent_controls; DROP TABLE recovery_finance; DROP TABLE internet_events; DROP TABLE internet_policy; ALTER TABLE turns DROP COLUMN research_sources;
      DROP TABLE memory_turn_refs; DROP TABLE memory_proposals; DROP TABLE memory_revisions;
      ALTER TABLE turns DROP COLUMN memory_refs;
      DROP TRIGGER memory_add; DROP TRIGGER memory_change; DROP TRIGGER memory_remove;
      DROP TABLE memory_fts; DROP TABLE memory_entries; DROP TABLE memory_policy;
      ALTER TABLE conversations DROP COLUMN memory_enabled; ALTER TABLE turns DROP COLUMN memory_isolated;
      DROP INDEX charge_group; ALTER TABLE model_charges DROP COLUMN group_id;
      ALTER TABLE model_charges DROP COLUMN stage; ALTER TABLE turns DROP COLUMN voice_group; ALTER TABLE turns DROP COLUMN original_transcript;
      DROP TABLE voice_settings; DROP TABLE voice_operations; PRAGMA user_version = 4;`)
  }
  using migrated = new TestMemory(filename)
  assert.equal(migrated.detail(owner.userId, thread)?.turns[0].output, 'Жауап сақталды.')
  assert.equal(migrated.cloudConsentMode(owner.userId), 'always')
  assert.equal(migrated.replyProfile(owner.userId), 'detailed')
  assert.equal(migrated.billing.report(owner.userId).limits.monthCents, 600)
  assert.equal(migrated.billing.report(owner.userId).month.usage.reasoning, 2)
  assert.equal(migrated.billing.voiceCosts(owner.userId).text.day, 100_000)
  assert.deepEqual(migrated.voiceSettings(owner.userId), defaultVoice)
})

test('voice sensitivity defaults on old settings and persists without broadening provider permission', () => {
  using directory = tempDirectory('mansur-voice-settings-')
  const filename = join(directory.path, 'test.sqlite')
  new Memory(filename).close()
  {
    using old = new DatabaseSync(filename)
    const { sensitivity: _sensitivity, ...saved } = defaultVoice
    old.prepare('INSERT INTO voice_settings VALUES (?, ?)').run(owner.userId, JSON.stringify({
      ...saved, enabled: true, autoplay: true, device: 'synthetic-device', language: 'kk', stt: 'azure', azureAudioConsent: true,
    }))
  }

  {
    using first = new TestMemory(filename)
    const manager = new VoiceSessionManager(first)
    const before = manager.report(owner).settings
    assert.equal(before.sensitivity, 'normal')
    assert.throws(() => manager.update(owner, { ...before, sensitivity: 'maximum' }), { code: 'invalid_request' })
    manager.update(owner, { ...before, sensitivity: 'low', headphoneInterrupt: true })
  }

  using reopened = new TestMemory(filename)
  const current = reopened.voiceSettings(owner.userId)
  assert.equal(current.sensitivity, 'low')
  assert.equal(current.device, 'synthetic-device')
  assert.equal(current.autoplay, true)
  assert.equal(current.azureAudioConsent, true)
  assert.equal(current.audioConsent, false)
  assert.equal(current.elevenAudioConsent, false)
  assert.equal(current.synthesisConsent, false)
  assert.equal('headphoneInterrupt' in current, false)
})
