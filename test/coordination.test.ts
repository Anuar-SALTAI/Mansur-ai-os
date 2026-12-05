import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAgentPreferences } from '../shared/agents.ts'
import { coordinationIntent } from '../shared/coordination.ts'
import type { TurnEvent, Locale } from '../shared/protocol.ts'
import { BackupService } from '../server/backup/service.ts'
import { MansurCore } from '../server/core.ts'
import { MasterAgent } from '../server/agents/service.ts'
import { checkArithmetic, mockRoleReply } from '../server/agents/roles.ts'
import { InternetTools } from '../server/internet/tools.ts'
import { PublicWebTransport } from '../server/internet/transport.ts'
import { initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import type { MeteredProvider } from '../server/providers/model.ts'
import { defaultVoice } from '../shared/voice.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import { voiceReservation } from '../server/voice/tariffs.ts'
import { TestMemory, tempDirectory } from './fixtures/resources.ts'

const owner = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' } as const
const uid = owner.userId
const luna = 'gpt-6-luna'
const terra = 'gpt-6.1-terra'
const quick = 'Сәлем! Бүгін көңіл-күйің қалай?'
const kk = 'Қазақстанда мемлекеттік сатып алуға қатысу үшін кәсіпкер қандай дайындықтан өтуі керек? Қажетті құжаттарды, негізгі талаптарды және ықтимал тәуекелдерді анықтап, іс-қимыл жоспарын дайында'
const ru = 'Сопоставь варианты развития школы, проверь ограничения, оцени риски и предложи план действий по этапам'
const demography = 'Қазақстанның 2026 жылғы демографиялық жағдайын талдап, 2025 жылмен салыстыр. Халықтың табиғи өсімі, туу және өлім көрсеткіштері бойынша қорытынды жаса. Ресми дереккөздерге сүйен'
const secretMarker = 'SyntheticPrivateMarker'
const firstQuote = 'Туу және өлім көрсеткіштері бойынша 2026 жылғы қаңтар–маусымдағы табиғи өсім 120 адам болды.'
const newQuote = 'Туу және өлім көрсеткіштері бойынша 2025 жылғы қаңтар–маусымдағы табиғи өсім 100 адам болды.'
const timeout = AbortSignal.timeout

async function send(core: MansurCore, conversationId: string, text: string, locale: Locale,
  options: { voiceSession?: string; handsFree?: boolean; cloudConsent?: boolean; direct?: boolean } = {}) {
  const turnId = randomUUID()
  const events: TurnEvent[] = []
  await core.run(owner, { turnId, conversationId, text, locale, ...options }, timeout(5000), (event) => { events.push(event) })
  return { turnId, events }
}

async function finished(agent: MasterAgent, id: string) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const task = agent.detail(owner, id)
    if (task.state !== 'running') return task
    await delay(10)
  }
  assert.fail('Agent task did not complete within the fixture deadline')
}

function cloud(engine: string, onStage: (stage: string, text: string) => unknown = () => undefined): MeteredProvider {
  return { async countInput() { return 150 }, async *stream(request, accounting) {
    const phase = request.instructions.split('\n', 1)[0].slice('MANSUR_AGENT_STAGE='.length)
    const text = request.messages[0].content
    assert.equal(request.structured?.name, 'mansur_' + phase + (phase === 'review' ? '_v2' : '_v1'), engine)
    const reply = onStage(phase, text) ?? mockRoleReply(text, request.instructions, request.locale)
    accounting?.onUsage({ input: 100, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 60, reasoning: 0 })
    yield JSON.stringify(reply)
  } }
}

test('bilingual intent distinguishes conversation, memory, short research, and composite work', () => {
  assert.equal(coordinationIntent(quick), 'chat')
  assert.equal(coordinationIntent('Расскажи анекдот про космос'), 'chat')
  assert.equal(coordinationIntent('Какой мой любимый цвет?'), 'memory')
  assert.equal(coordinationIntent('Найди актуальный курс тенге'), 'research')
  assert.equal(coordinationIntent(kk), 'agents')
  assert.equal(coordinationIntent(ru), 'agents')
  assert.equal(coordinationIntent(demography), 'agents')
  assert.equal(coordinationIntent('Без агентов. ' + ru), 'chat')
  assert.equal(coordinationIntent('Переведи: «' + ru + '»'), 'chat')
})

test('arithmetic distinguishes unsupported inputs and incorrect results from reproducible calculations', () => {
  const claims = [{ id: 1, quote: '100 and 120 are published.' }]
  assert.equal(checkArithmetic({ left: '100', right: '120', result: '20', operation: 2 }, claims), 'verified')
  assert.equal(checkArithmetic({ left: '100', right: '120', result: '33', operation: 2 }, claims), 'incorrect')
  assert.equal(checkArithmetic({ left: '100', right: '555', result: '655', operation: 0 }, claims), 'unsupported')
})

test('suggestion costs nothing, starts on explicit approval and promotes the same persisted chat turn', async () => {
  using db = new TestMemory(':memory:')
  let ordinary = 0
  const mock = new MockProvider()
  const core = new MansurCore(db, new ModelRouter({ stream(request) {
    if (!request.instructions.startsWith('MANSUR_AGENT_STAGE=')) ordinary++
    return mock.stream(request)
  } }))
  const conversation = core.create(owner).id
  const plain = await send(core, conversation, quick, 'kk')
  assert.equal(db.getTurn(conversation, plain.turnId)?.agentProposal, undefined)
  assert.equal(ordinary, 1)
  const proposed = await send(core, conversation, kk, 'kk')
  assert.equal(db.getTurn(conversation, proposed.turnId)?.agentProposal, true)
  assert.equal(core.agents.view(owner).tasks.length, 0)
  assert.equal(ordinary, 1)
  assert.throws(() => db.voiceReply(uid, conversation, proposed.turnId), { code: 'not_found' })
  const action = { id: proposed.turnId, conversation, locale: 'kk', cloud: false, web: false }
  core.agents.acceptProposal(owner, action)
  const completed = await finished(core.agents, proposed.turnId)
  assert.equal(completed.state, 'completed')
  assert.equal(core.agents.acceptProposal(owner, action).state, 'completed')
  const history = core.detail(owner, conversation)
  assert.equal(history.turns.length, 2)
  assert.equal(history.turns[1].agentTaskId, completed.id)
  assert.equal(history.turns[1].agentProposal, undefined)
  assert.match(history.turns[1].output, /дерек жеткіліксіз/u)
  assert.equal(db.voiceReply(uid, conversation, proposed.turnId).groupId, 'agent:' + proposed.turnId)
  const voice = new VoiceSessionManager(db)
  await assert.rejects(async () => voice.speak(owner, randomUUID(), { conversation, turn: proposed.turnId, automatic: false },
    'kk', timeout(5000)), { code: 'voice_disabled' })
  db.setVoiceSettings(uid, { ...defaultVoice, enabled: true, tts: 'mock' })
  const wav = await voice.speak(owner, randomUUID(), { conversation, turn: proposed.turnId, automatic: false }, 'kk', timeout(5000))
  assert.ok(wav.audio.byteLength > 44)
  await voice.stop()
  assert.equal(ordinary, 1)
  assert.equal(db.billing.report(uid).month.costNanos, 0)
  await send(core, conversation, ru, 'ru', { direct: true })
  assert.equal(ordinary, 2)
})

test('automatic routing accepts a real STT session and preserves its spending group in chat and TTS', async () => {
  using db = new TestMemory(':memory:')
  const core = new MansurCore(db, new ModelRouter(new MockProvider(), [{ id: luna, provider: 'openai', client: cloud(luna) }]))
  const conversation = core.create(owner, luna, true).id
  // Hands-free may use standing consent, never an implied per-message consent.
  db.setCloudConsentMode(uid, 'always')
  assert.throws(() => core.agents.savePreferences(owner, { ...defaultAgentPreferences, mode: 'auto' }), { code: 'invalid_request' })
  core.agents.savePreferences(owner, { ...defaultAgentPreferences, mode: 'auto', autoCloud: true, confirmed: true, budgetCents: 1,
    models: { master: luna, researcher: luna, reviewer: luna } })
  db.setVoiceSettings(uid, { ...defaultVoice, enabled: true, stt: 'openai', audioConsent: true })
  const voice = randomUUID()
  const sttCost = 2_000_000
  db.beginVoiceOperation(uid, conversation, voice, 'stt', true, null, voiceReservation('stt', voice, sttCost, 'fixture'))
  db.finishVoiceOperation(uid, conversation, voice, 'ready', { costNanos: sttCost }, kk)
  const request = await send(core, conversation, kk, 'kk', { voiceSession: voice, handsFree: true })
  const completed = await finished(core.agents, request.turnId)
  assert.equal(completed.state, 'completed')
  assert.equal(db.getTurn(conversation, completed.id)?.originalTranscript, kk)
  assert.throws(() => db.requireVoiceSession(uid, conversation, voice), { code: 'voice_session' })
  assert.ok(completed.cost.spent > 0)
  assert.equal(db.voiceReply(uid, conversation, completed.id).groupId, voice)
  assert.equal(db.billing.allowances(uid, Date.now(), voice).request, 50_000_000 - sttCost - completed.cost.spent)
})

test('auto keeps per-message consent and turns confirm-mode INTERNET into a proposal', async () => {
  using db = new TestMemory(':memory:')
  let generations = 0
  const core = new MansurCore(db, new ModelRouter(new MockProvider(),
    [{ id: luna, provider: 'openai', client: cloud(luna, () => { generations++ }) }]), undefined, undefined, new InternetTools())
  const conversation = core.create(owner, luna, true).id
  const prefs = { ...defaultAgentPreferences, mode: 'auto', autoWeb: true, autoCloud: true, confirmed: true, budgetCents: 2,
    models: { master: luna, researcher: luna, reviewer: luna } }
  core.agents.savePreferences(owner, prefs)
  core.setInternetPolicy(owner, { mode: 'confirm', provider: 'wikimedia', confirmed: true })
  const review = await send(core, conversation, kk, 'kk', { cloudConsent: true })
  assert.equal(db.getTurn(conversation, review.turnId)?.agentProposal, true)
  core.setInternetPolicy(owner, { mode: 'off', provider: 'wikimedia' })
  const unconfirmed = await send(core, conversation, ru, 'ru')
  assert.equal(db.getTurn(conversation, unconfirmed.turnId)?.agentProposal, true)
  assert.equal(generations, 0)
})

test('persisted model choices survive restart and adaptive Terra needs explicit allowance and headroom', async () => {
  using fixture = tempDirectory('mansur-coordination-models-')
  const file = join(fixture.path, 'database.sqlite')
  const models = new ModelRouter(new MockProvider(), [
    { id: luna, provider: 'openai', client: cloud(luna) }, { id: terra, provider: 'openai', client: cloud(terra) },
  ])
  let conversation: string
  const prefs = { ...defaultAgentPreferences, mode: 'suggest', strategy: 'adaptive', confirmed: true, budgetCents: 5,
    models: { master: luna, researcher: luna, reviewer: luna } }
  {
    using first = new TestMemory(file)
    const core = new MansurCore(first, models)
    conversation = core.create(owner, luna, true).id
    core.agents.savePreferences(owner, prefs)
  }
  using db = new TestMemory(file)
  const core = new MansurCore(db, models)
  assert.deepEqual(core.agents.preferences(owner).models, prefs.models)
  for (const [allowTerra, budgetCents, expected] of [[false, 5, luna], [true, 1, luna], [true, 5, terra]] as const) {
    core.agents.savePreferences(owner, { ...prefs, allowTerra, budgetCents })
    const suggestion = await send(core, conversation, ru, 'ru')
    core.agents.acceptProposal(owner, { id: suggestion.turnId, conversation, locale: 'ru', cloud: true, web: false })
    const task = await finished(core.agents, suggestion.turnId)
    assert.equal(task.state, 'completed', JSON.stringify(task))
    assert.equal(task.assignments[0].model, expected)
    assert.equal(task.assignments.find(({ role }) => role === 'researcher')?.model, luna)
    assert.equal(task.cost.held, 0)
  }
  assert.equal(db.billing.report(uid).limits.requestCents, 5)
})

test('reviewer initiates a new language-scoped search, verifies arithmetic, and publishes new evidence without double charging', async () => {
  using db = new TestMemory(':memory:')
  const calls: URL[] = []
  let reviews = 0
  const financial = cloud(luna, (phase, raw) => {
    const input = JSON.parse(raw)
    if (phase === 'review') {
      reviews++
      if (reviews === 2) assert.deepEqual(input.claims.map((claim: { quote: string }) => claim.quote), [newQuote, firstQuote])
      return { reject: [], concerns: 'Сравнить согласованные полугодия.', disputed: false, insufficient: reviews === 1,
        followup: reviews === 1 ? { reason: 'Нужна публикация за 2025. ' + secretMarker, focus: 'periods', language: 'en' } : null,
        calculation: reviews === 2 ? { left: '120', right: '100', result: '20', operation: 1 } : null }
    }
    if (phase === 'research' || phase === 'refine') {
      const quote = phase === 'refine' ? newQuote : firstQuote
      const evidence = input.evidence.find((item: { text: string }) => item.text.includes(quote))
      assert.ok(evidence, JSON.stringify(input.evidence))
      return { claims: [{ id: evidence.id, quote }] }
    }
  })
  const transport = new PublicWebTransport(async () => [{ address: '93.184.215.14', family: 4 }], async (url) => {
    calls.push(url)
    const index = url.hostname === 'api.search.brave.com'
    const next = url.pathname.endsWith('/new')
    const firstTitle = 'Kazakhstan demography birth death natural growth'
    const content = index ? JSON.stringify({ web: { results: [
      { title: firstTitle, url: 'https://stat.gov.kz/ru/publications/unrelated' },
      { title: firstTitle, url: 'https://stat.gov.kz/ru/publications/' + (url.searchParams.get('q')?.includes('reporting period') ? 'new' : 'old') },
    ] } }) : '<title>Қазақстан демографиялық статистика</title><main>' +
      (url.pathname.endsWith('/unrelated') ? 'A public article about bridge construction and traffic lights in a city.' : next ? newQuote : firstQuote) + '</main>'
    return { status: 200, headers: { 'content-type': index ? 'application/json' : 'text/html' },
      body: (async function* () { yield Buffer.from(content) })(), close() {} }
  })
  const tools = new InternetTools(transport, { token: 'synthetic-coordination-search', rateNanos: 5_000_000 })
  const core = new MansurCore(db, new ModelRouter(new MockProvider(), [{ id: luna, provider: 'openai', client: financial }]), undefined, undefined, tools)
  const conversation = core.create(owner, luna, true).id
  core.setInternetPolicy(owner, { mode: 'confirm', provider: 'brave', confirmed: true })
  core.agents.savePreferences(owner, { ...defaultAgentPreferences, confirmed: true, budgetCents: 5,
    models: { master: luna, researcher: luna, reviewer: luna } })
  const turn = await send(core, conversation, demography, 'kk')
  core.agents.acceptProposal(owner, { id: turn.turnId, conversation, locale: 'kk', cloud: true, web: true })
  const task = await finished(core.agents, turn.turnId)
  assert.equal(task.state, 'completed', JSON.stringify(task))
  const lookups = calls.filter(({ hostname }) => hostname === 'api.search.brave.com')
  assert.ok(lookups.some((url) => url.searchParams.get('q')?.includes('reporting period')))
  assert.ok(lookups.length <= 3)
  assert.ok(calls.every((url) => !url.href.includes(secretMarker)))
  assert.equal(task.review?.arithmetic, 'verified')
  assert.ok(task.report?.claims.some(({ quote }) => quote === newQuote))
  assert.ok(task.report?.claims.some(({ quote }) => quote === firstQuote))
  assert.ok(!task.evidence.some(({ source }) => source.url.endsWith('/unrelated')))
  assert.equal(task.review?.followup?.focus, 'periods')
  assert.ok(db.getTurn(conversation, task.id)?.researchSources?.some(({ url }) => url.endsWith('/new')))
  assert.equal(task.cost.spent, db.billing.report(uid).month.costNanos)
  assert.equal(task.cost.spent, task.operations.reduce((sum, item) => sum + item.cost.spent, 0))
  assert.equal(task.cost.held, 0)
  assert.equal(core.detail(owner, conversation).turns[0].agentProgress?.cost.spent, task.cost.spent)
})

test('schema 12 upgrades and archive restore suspends automatic coordination without deleting saved models', async () => {
  using fixture = tempDirectory('mansur-coordination-restore-')
  const backup = await BackupService.open(fixture.path)
  const phrase = 'synthetic coordination recovery phrase'
  try {
    {
      using before = new DatabaseSync(backup.database)
      initializeSchema(before, 0, 12)
    }
    {
      using db = new TestMemory(backup.database)
      assert.equal(db.agents.preferences(uid).mode, 'suggest')
      const core = new MansurCore(db, new ModelRouter(new MockProvider(), [{ id: luna, provider: 'openai', client: null }]))
      core.agents.savePreferences(owner, { ...defaultAgentPreferences, mode: 'auto', autoCloud: true, autoWeb: true, confirmed: true,
        models: { master: luna, researcher: luna, reviewer: luna } })
    }
    backup.unlock(phrase)
    const fresh = await backup.call({ action: 'create', targets: ['local'] })
    assert.ok('report' in fresh)
    const id = fresh.report.locations[0].archives[0].id
    const preview = await backup.call({ action: 'prepare', target: 'local', id, passphrase: phrase })
    assert.ok('ticket' in preview)
    await backup.call({ action: 'restore', ticket: preview.ticket, confirmed: true })
    await backup.installConfirmed()
    using restored = new TestMemory(backup.database)
    const policy = restored.agents.preferences(uid)
    assert.equal(policy.mode, 'suggest')
    assert.equal(policy.autoCloud, false)
    assert.equal(policy.autoWeb, false)
    assert.equal(policy.models.master, luna)
    assert.ok(restored.agents.halted(uid))
    assert.ok(restored.billing.recoveryStatus())
  } finally { await backup.close() }
})
