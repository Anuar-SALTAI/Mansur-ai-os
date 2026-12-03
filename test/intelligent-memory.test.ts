import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { MansurCore } from '../server/core.ts'
import { extractMemory } from '../server/memory-extraction.ts'
import { PublicReply } from '../server/public-reply.ts'
import { Memory } from '../server/memory.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { OpenAIProvider } from '../server/providers/openai.ts'
import type { MeteredProvider } from '../server/providers/model.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import { defaultVoice } from '../shared/voice.ts'
import type { Locale, TurnEvent } from '../shared/protocol.ts'
import { TestMemory, tempDirectory } from './fixtures/resources.ts'

const owner = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' } as const
const id = owner.userId
const signal = new AbortController().signal
const mock = { async *stream() { yield 'Понятно.' } }
const luna = 'gpt-6-luna'
const approved = { enabled: true, cloudAllowed: false, capture: 'auto', autoConfirmed: true } as const

function makeCore(storage: Memory, provider?: MeteredProvider) {
  return new MansurCore(storage, new ModelRouter(mock, provider ? [{ id: luna, provider: 'openai', client: provider }] : []))
}

async function turn(core: MansurCore, conversationId: string, text: string, options: {
  locale?: Locale; voiceSession?: string; handsFree?: boolean; cloudConsent?: boolean; memoryReview?: boolean
} = {}) {
  const events: TurnEvent[] = []
  const turnId = randomUUID()
  await core.run(owner, { conversationId, turnId, text, locale: 'ru', ...options }, signal, (event) => { events.push(event) })
  return { events, turnId, text: events.flatMap((event) => event.type === 'delta' ? [event.delta] : []).join('') }
}

function pending(core: MansurCore) { return core.memoryPage(owner, { text: '', offset: 0 }).proposals! }

test('one RU/KZ onboarding narrative becomes a package without saving guesses, quotes, or credentials', () => {
  using storage = new TestMemory(':memory:')
  const core = makeCore(storage)
  core.setMemoryPolicy(owner, approved)
  const token = 'sk-' + 'synthetic'.repeat(4)
  const story = [
    'Менің атым Айдар.', 'Мен Астана қаласында тұрамын.', 'Мой любимый цвет — синий.', 'Я работаю инженером.',
    'Менің қызым бар.', 'Я получил диплом в 2024 году.', 'Я планирую выучить казахский.', 'Я временно работаю из дома.',
    'Проект Сарыарқа — этап: тестирование.', 'Проект Сарыарқа — решение: SQLite.',
    'Возможно, я архитектор.', '«Мой любимый напиток — чай».', 'Я не люблю кофе.',
    'Я люблю это предложение.', 'Я люблю пароль: ' + token, 'Есте сақта: ложный факт.',
  ].join(' ')
  const activity = core.memoryOnboarding(owner, story)
  assert.equal(activity.proposed, 9)
  assert.equal(activity.saved, 0)
  assert.ok(activity.batchId)
  const drafts = pending(core)
  assert.ok(drafts.every((item) => item.batchId === activity.batchId))
  assert.equal(drafts.length, 9)
  assert.equal(new Set(drafts.map(({ draft }) => draft.category)).size, 6)
  assert.equal(drafts.find(({ draft }) => draft.category === 'projects')?.draft.project?.decisions, 'SQLite')
  assert.doesNotMatch(JSON.stringify(drafts), /пароль|архитектор|ложный факт|люблю кофе|sk-/)
  assert.equal(core.exportMemory(owner).entries.length, 0)
  const ids = drafts.map((item) => item.id)
  assert.throws(() => core.resolveMemoryProposals(owner, ids, true, true, false), { code: 'memory_consent' })
  assert.equal(core.exportMemory(owner).entries.length, 0)
  const result = core.resolveMemoryProposals(owner, ids, true, true, true)
  assert.equal(result.processed, 9)
  assert.equal(result.saved, 9)
  assert.equal(result.entries.length, 9)
  assert.ok(core.exportMemory(owner).entries.every(({ source, cloudAllowed }) => source.kind === 'onboarding' && !cloudAllowed))
  assert.equal(pending(core).length, 0)
})

test('review and automatic policies respect confirmation, bilingual duplicates, conflicts and revisions', async () => {
  using storage = new TestMemory(':memory:')
  const core = makeCore(storage)
  const chat = core.create(owner).id
  const first = await turn(core, chat, 'Мой любимый цвет — синий.')
  assert.equal(first.events.at(-1)?.type, 'finished')
  assert.equal(pending(core).length, 1)
  assert.equal(pending(core)[0].source.kind, 'conversation')
  await turn(core, chat, 'Менің сүйікті түсім — көк.', { locale: 'kk' })
  assert.equal(pending(core).length, 1)
  assert.equal(core.exportMemory(owner).entries.length, 0)
  assert.throws(() => core.setMemoryPolicy(owner, { ...approved, autoConfirmed: false }), { code: 'memory_consent' })
  core.resolveMemoryProposals(owner, [pending(core)[0].id], true, true, false)
  core.setMemoryPolicy(owner, approved)
  await turn(core, chat, 'Менің сүйікті түсім — көк.', { locale: 'kk' })
  assert.equal(pending(core).length, 0)
  await turn(core, chat, 'Менің сүйікті түсім — жасыл.', { locale: 'kk' })
  assert.equal(core.exportMemory(owner).entries[0].text, 'синий')
  const change = pending(core)[0]
  assert.equal(change.conflict, true)
  assert.throws(() => core.resolveMemoryProposals(owner, [change.id], true, true, false), { code: 'memory_consent' })
  core.resolveMemoryProposals(owner, [change.id], true, true, true)
  const updated = core.exportMemory(owner).entries[0]
  assert.equal(updated.text, 'жасыл')
  assert.equal(core.memoryRevisions(owner, updated.id)[0].draft.text, 'синий')
  assert.equal(core.memoryRevisions(owner, updated.id)[0].source.kind, 'conversation')
  await turn(core, chat, 'Я люблю играть на домбре. Меня зовут Айдар.')
  assert.ok(core.exportMemory(owner).entries.some(({ text }) => text === 'играть на домбре'))
  assert.equal(pending(core)[0].sensitive, true)
  core.setMemoryPolicy(owner, { enabled: false, cloudAllowed: false })
  await turn(core, chat, 'Я планирую открыть студию.')
  assert.equal(pending(core).length, 1)
  assert.throws(() => core.resolveMemoryProposals(owner, [pending(core)[0].id], true, true, true), { code: 'memory_consent' })
  core.deleteMemory(owner, updated.id, { revision: updated.revision, confirmed: true })
  assert.throws(() => core.memoryRevisions(owner, updated.id), { code: 'not_found' })
})

test('project updates add distinct fields but require confirmation to change an existing phase', async () => {
  using storage = new TestMemory(':memory:')
  const core = makeCore(storage)
  core.setMemoryPolicy(owner, approved)
  const chat = core.create(owner).id
  await turn(core, chat, 'Наш проект Навигатор сейчас находится на этапе прототип.')
  await turn(core, chat, 'Проект Навигатор — решение: SQLite.')
  await turn(core, chat, 'Проект Меридиан — этап: исследование.')
  const other = core.create(owner).id
  const response = await turn(core, other, 'На какой стадии проект Навигатор?')
  assert.match(response.text, /прототип/)
  assert.doesNotMatch(response.text, /Меридиан/)
  assert.match((await turn(core, other, 'Біздің жобамыз қай кезеңде?', { locale: 'kk' })).text, /Навигатор.*прототип/)
  const project = core.exportMemory(owner).entries.find(({ title }) => title === 'Навигатор')!
  assert.equal(project.project?.decisions, 'SQLite')
  assert.equal(core.memoryRevisions(owner, project.id)[0].draft.project?.stage, 'прототип')
  await turn(core, chat, 'Біздің Навигатор жобамыз пилот кезеңіне өтті.')
  const change = pending(core)[0]
  assert.equal(change.draft.project?.decisions, 'SQLite')
  assert.equal(change.conflict, true)
  core.resolveMemoryProposals(owner, [change.id], true, true, true)
  assert.match((await turn(core, other, 'На каком этапе проект Навигатор?')).text, /пилот/)
  core.setDialogueMemory(owner, other, false)
  assert.match((await turn(core, other, 'На каком этапе проект Навигатор?')).text, /отключена/)
})

test('onboarding proposals and expiry survive SQLite restart', () => {
  using dir = tempDirectory('mansur-memory-intelligent-')
  const path = join(dir.path, 'memory.sqlite')
  {
    using storage = new TestMemory(path)
    const core = makeCore(storage)
    core.memoryOnboarding(owner, 'Мой любимый напиток — чай.')
    storage.persistent.setPolicy(id, approved)
    storage.persistent.capture(id, extractMemory('Я временно живу у друга.', 1), { kind: 'manual' })
  }
  using storage = new TestMemory(path)
  const core = makeCore(storage)
  assert.equal(pending(core).length, 1)
  assert.equal(pageAmount(core, 'друга'), 0)
  assert.deepEqual(storage.persistent.relevant(id, 'друга', false), [])
  const item = pending(core)[0]
  core.resolveMemoryProposals(owner, [item.id], true, true, false)
  assert.equal(pageAmount(core, 'сусын'), 1)
})

function pageAmount(core: MansurCore, text: string) { return core.memoryPage(owner, { text, offset: 0 }).total }

test('a cloud model nominates only verbatim candidates inside the original metered reply', async () => {
  using storage = new TestMemory(':memory:')
  const calls = { count: 0, generate: 0 }
  const direct = 'Я ежегодно организую встречу выпускников.'
  const wrong = 'Я получил Нобелевскую премию.'
  const provider: MeteredProvider = {
    async countInput(request) {
      calls.count++
      assert.match(request.instructions, /verbatim clause from the latest/)
      assert.doesNotMatch(JSON.stringify(request.messages), /PRIVATE_UNRELATED/)
      return 180
    },
    async *stream(_request, accounting) {
      calls.generate++
      accounting?.onUsage({ input: 140, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 84, reasoning: 0 })
      const evidence = JSON.stringify([{ category: 'episodes', evidence: direct }, { category: 'facts', evidence: wrong }])
      yield 'Понятно. <mansur-'
      yield 'memory>' + evidence
      yield '</mansur-memory>'
    },
  }
  const core = makeCore(storage, provider)
  core.setMemoryPolicy(owner, approved)
  core.saveMemory(owner, { title: 'Уникальная запись', text: 'PRIVATE_UNRELATED', category: 'facts',
    status: 'confirmed', cloudAllowed: false, confirmed: true })
  const chat = core.create(owner, luna, true).id
  await assert.rejects(turn(core, chat, direct), { code: 'cloud_consent' })
  assert.deepEqual(calls, { count: 0, generate: 0 })
  const answer = await turn(core, chat, direct, { cloudConsent: true })
  assert.equal(answer.text.trim(), 'Понятно.')
  assert.doesNotMatch(storage.getTurn(chat, answer.turnId)?.output ?? '', /mansur-memory|Нобелевск/)
  assert.deepEqual(calls, { count: 1, generate: 1 })
  assert.equal(pending(core).length, 1)
  assert.equal(pending(core)[0].evidence, direct)
  assert.equal(pending(core)[0].sensitive, true)
  assert.equal(core.exportMemory(owner).entries.length, 1)
  const local = await turn(core, chat, 'Мен туралы не білесің?', { locale: 'kk' })
  assert.match(local.text, /Жазба|жазба/)
  assert.deepEqual(calls, { count: 1, generate: 1 })
  const messages = storage.context(chat)
  assert.ok(!messages.some(({ input }) => input === 'Мен туралы не білесің?'))
  storage.billing.setLimits(id, { requestCents: 0, dayCents: 100, monthCents: 500 })
  await assert.rejects(turn(core, chat, 'Я планирую создать проект.', { cloudConsent: true }), { code: 'budget_limit' })
  assert.deepEqual(calls, { count: 1, generate: 1 })
})

test('voice turns capture and recall while cloud speech needs independent consent, current revisions and budget', async () => {
  using storage = new TestMemory(':memory:')
  const core = makeCore(storage)
  core.setMemoryPolicy(owner, approved)
  const chat = core.create(owner).id
  storage.setVoiceSettings(id, { ...defaultVoice, enabled: true, autoplay: true, tts: 'azure', synthesisConsent: true })
  function session(text: string) {
    const operation = randomUUID()
    storage.beginVoiceOperation(id, chat, operation, 'stt', false, null)
    storage.finishVoiceOperation(id, chat, operation, 'ready', undefined, text)
    return operation
  }
  const statement = 'Менің сүйікті түсім — көк. Мен кітап оқығанды ұнатамын. Менің қызым бар.'
  await turn(core, chat, statement, { locale: 'kk', voiceSession: session(statement), handsFree: true })
  const notes = core.exportMemory(owner).entries
  const record = notes.find((item) => item.concept === 'preference.color')!
  assert.equal(record.text, 'көк')
  assert.equal(notes.length, 2)
  assert.equal(pending(core)[0].sensitive, true)
  const question = 'Менің ұнататын түсім қандай?'
  const blocked = await turn(core, chat, question, { locale: 'kk', voiceSession: session(question), handsFree: true })
  assert.match(blocked.text, /сүйікті түсіңіз — көк/)
  assert.equal(blocked.events.some((event) => event.type === 'started' && event.memorySpeech), false)
  assert.throws(() => storage.voiceReply(id, chat, blocked.turnId), { code: 'memory_consent' })
  core.saveMemory(owner, { ...record, cloudAllowed: true, confirmed: true }, record.id)
  assert.throws(() => core.setMemoryPolicy(owner, { enabled: true, cloudAllowed: false, speechAllowed: true }), { code: 'memory_consent' })
  core.setMemoryPolicy(owner, { enabled: true, cloudAllowed: false, speechAllowed: true, speechConfirmed: true })
  const allowed = await turn(core, chat, question, { locale: 'kk', voiceSession: session(question), handsFree: true })
  assert.equal(allowed.events.some((event) => event.type === 'started' && event.memorySpeech), true)
  let synthesized = ''
  const service = new VoiceSessionManager(storage, { tts: { nanosPerCharacter: 1000, provider: { async speak(text) {
    synthesized = text
    return { audio: Buffer.from('fixture'), type: 'audio/mpeg' }
  } } } })
  storage.billing.setLimits(id, { requestCents: 0, dayCents: 100, monthCents: 500 })
  await assert.rejects(service.speak(owner, randomUUID(), { conversation: chat, turn: allowed.turnId, automatic: true }, 'kk', signal), { code: 'budget_limit' })
  assert.equal(synthesized, '')
  storage.billing.setLimits(id, { requestCents: 1, dayCents: 100, monthCents: 500 })
  await service.speak(owner, randomUUID(), { conversation: chat, turn: allowed.turnId, automatic: true }, 'kk', signal)
  assert.match(synthesized, /көк/)
  core.setMemoryPolicy(owner, { enabled: true, cloudAllowed: false, speechAllowed: false })
  assert.throws(() => storage.voiceReply(id, chat, allowed.turnId), { code: 'memory_consent' })
})

test('memory markup is bounded and never leaks through a split or truncated response', () => {
  const reader = new PublicReply()
  assert.equal(reader.push('Ответ <mansur-'), 'Ответ ')
  assert.equal(reader.push('memory>' + 'x'.repeat(5000)), '')
  assert.equal(reader.push('</mansur-memory>'), '')
  assert.equal(reader.memoryEvidence, '')
  const partial = new PublicReply()
  assert.equal(partial.push('Ответ <mansur-memory>partial'), 'Ответ ')
  assert.equal(partial.finish(), '')
  assert.equal(partial.memoryEvidence, '')
})


test('conflicting statements and stale revisions cannot be auto-applied or approved atomically', async () => {
  using storage = new TestMemory(':memory:')
  const core = makeCore(storage)
  const chat = core.create(owner).id
  await turn(core, chat, 'Мой любимый цвет — синий.')
  core.setMemoryPolicy(owner, approved)
  await turn(core, chat, 'Мой любимый цвет — зелёный.')
  assert.equal(core.exportMemory(owner).entries.length, 0)
  const conflicts = pending(core)
  assert.ok(conflicts.every(({ conflict }) => conflict))
  const ids = conflicts.map((proposal) => proposal.id)
  assert.equal(ids.length, 2)
  assert.throws(() => core.resolveMemoryProposals(owner, [ids[1]], true, true, false), { code: 'memory_consent' })
  assert.throws(() => core.resolveMemoryProposals(owner, ids, true, true, true), { code: 'conflict' })
  assert.equal(core.exportMemory(owner).entries.length, 0)
  assert.equal(pending(core).length, 2)
  const chosen = pending(core).find(({ draft }) => draft.text === 'синий')!
  core.resolveMemoryProposals(owner, [chosen.id], true, true, true)
  const old = core.exportMemory(owner).entries[0]
  assert.throws(() => core.resolveMemoryProposals(owner, [pending(core)[0].id], true, true, true), { code: 'conflict' })
  assert.equal(core.exportMemory(owner).entries[0].revision, old.revision)
})

test('finishing after a consent revocation accepts neither nominations nor normal facts', async () => {
  using storage = new TestMemory(':memory:')
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const provider: MeteredProvider = {
    async countInput() { return 100 },
    async *stream(_request, accounting) {
      started.resolve()
      await release.promise
      accounting?.onUsage({ input: 80, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 40, reasoning: 0 })
      yield 'Принято.'
    },
  }
  const core = makeCore(storage, provider)
  core.setMemoryPolicy(owner, approved)
  const chat = core.create(owner, luna, true).id
  const request = turn(core, chat, 'Мой любимый напиток — чай.', { cloudConsent: true })
  await started.promise
  core.setDialogueMemory(owner, chat, false)
  release.resolve()
  assert.match((await request).text, /Принято/)
  assert.equal(pending(core).length, 0)
  assert.equal(core.exportMemory(owner).entries.length, 0)
})

test('legacy blue is stated once and confirmed green replaces it across SQLite restart', async () => {
  using dir = tempDirectory('mansur-color-regression-')
  const path = join(dir.path, 'memory.sqlite')
  let savedId = ''
  {
    using storage = new TestMemory(path)
    const core = makeCore(storage)
    const blue = core.saveMemory(owner, { title: 'Сүйікті түсім', text: 'Мой любимый цвет — синий.',
      category: 'preferences', status: 'confirmed', cloudAllowed: false, confirmed: true })
    savedId = blue.id
    const chat = core.create(owner).id
    assert.equal((await turn(core, chat, 'Какой мой любимый цвет?')).text, 'Ваш любимый цвет — синий.')
    await turn(core, chat, 'Менің сүйікті түсім бұрын көк еді, енді жасыл.', { locale: 'kk' })
    const [change] = pending(core)
    assert.equal(change.target?.id, blue.id)
    assert.equal(change.before?.text, 'Мой любимый цвет — синий.')
    assert.equal(change.draft.text, 'жасыл')
    assert.throws(() => core.resolveMemoryProposals(owner, [change.id], true, true, false), { code: 'memory_consent' })
    const permissionOnly = core.saveMemory(owner, { ...blue, cloudAllowed: true, confirmed: true }, blue.id)
    const result = core.resolveMemoryProposals(owner, [change.id], true, true, true)
    assert.equal(result.saved, 1)
    assert.equal(result.entries[0].id, blue.id)
    assert.equal(result.entries[0].text, 'жасыл')
    assert.equal(result.entries[0].revision, permissionOnly.revision + 1)
  }
  using storage = new TestMemory(path)
  const core = makeCore(storage)
  assert.equal(core.exportMemory(owner).entries.length, 1)
  assert.equal(storage.persistent.get(id, savedId)?.cloudAllowed, false)
  assert.equal(core.memoryRevisions(owner, savedId)[0].draft.text, 'Мой любимый цвет — синий.')
  const newChat = core.create(owner).id
  assert.equal((await turn(core, newChat, 'Менің сүйікті түсім қандай?', { locale: 'kk' })).text, 'Сіздің сүйікті түсіңіз — жасыл.')
})

test('Kazakh fishing statement answers interest questions in both languages without recalling a colour', async () => {
  using storage = new TestMemory(':memory:')
  const core = makeCore(storage)
  core.setMemoryPolicy(owner, approved)
  const chat = core.create(owner).id
  await turn(core, chat, 'Мой любимый цвет — синий.')
  const result = await turn(core, chat, 'Мен балық аулауды ұнатамын', { locale: 'kk' })
  assert.equal(result.events.find((event) => event.type === 'finished')?.memoryActivity?.saved, 1)
  const newChat = core.create(owner).id
  assert.equal((await turn(core, newChat, 'Менің қызығушылықтарым қандай?', { locale: 'kk' })).text,
    'Сіздің қызығушылықтарыңыз — балық аулау.')
  assert.equal((await turn(core, newChat, 'Какие у меня увлечения?')).text, 'Ваши увлечения — рыбалка.')
  assert.equal((await turn(core, newChat, 'Какой мой любимый цвет?')).text, 'Ваш любимый цвет — синий.')
})

test('Luna extracts eight grounded facts in one metered turn and receives only scoped memory for recall', async () => {
  using storage = new TestMemory(':memory:')
  const account = [
    'Бұл әңгімеде мені Айдар деп атай беріңіз, үйім Көкшетау қаласында.',
    'Я много лет провожу инженерные изыскания.', 'Среди цветов мне ближе тёмный изумруд.',
    'Бос күнімді балық аулауға арнаймын.', 'В Сарыарқа уже готов черновик прототипа.',
    'Сарыарқа нужна для учёта воды.', 'До весны собираюсь выпустить каталог.', 'В прошлом году состоялся мой первый марафон.',
  ]
  const candidates = [
    { kind: 'name', evidence: account[0], value: 'Айдар' },
    { kind: 'city', evidence: account[0], value: 'Көкшетау' },
    { kind: 'profession', evidence: account[1], value: 'инженерные изыскания' },
    { kind: 'color', evidence: account[2], value: 'тёмный изумруд' },
    { kind: 'interest', evidence: account[3], value: 'балық аулауға' },
    { kind: 'project', evidence: account[4], value: 'Сарыарқа', project: { stage: 'черновик прототипа' } },
    { kind: 'project', evidence: account[5], value: 'Сарыарқа', project: { goal: 'учёта воды' } },
    { kind: 'plan', evidence: account[6], value: 'выпустить каталог' },
    { kind: 'event', evidence: account[7], value: 'первый марафон' },
    { kind: 'city', evidence: account[0], value: 'Алматы' },
    { kind: 'event', evidence: 'У меня есть яхта.', value: 'яхта' },
    { kind: 'project', evidence: 'Я храню пароль для Демонстрации.', value: 'Демонстрации' },
  ]
  const story = [...account, 'Позднее он пошутил: «У меня есть яхта.»'].join(' ')
  assert.ok(extractMemory(story).length < 8)
  type Call = { path: string; model: string; input: { role: string; content: string }[]; instructions: string; store?: boolean }
  const calls: Call[] = []
  const provider = new OpenAIProvider('synthetic-test-key', luna, async (url, init) => {
    const path = new URL(String(url)).pathname
    const body = JSON.parse(String(init?.body)) as Omit<Call, 'path'>
    calls.push({ path, ...body })
    if (path.endsWith('/input_tokens')) return Response.json({ object: 'response.input_tokens', input_tokens: 1800 })
    assert.equal(path, '/v1/responses')
    const delta = body.input.at(-1)?.content === story
      ? `Түсіндім. <mansur-memory>${JSON.stringify(candidates)}</mansur-memory>`
      : 'Сіз балық аулауды ұнатасыз.'
    const events = [
      { type: 'response.output_text.delta', delta },
      { type: 'response.completed', response: { model: luna, service_tier: 'default', usage: {
        input_tokens: 1600, input_tokens_details: { cached_tokens: 0 }, output_tokens: 250,
        output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1850,
      } } },
    ]
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const core = makeCore(storage, provider)
  core.setMemoryPolicy(owner, approved)
  const cloud = core.create(owner, luna, true).id
  const sent = await turn(core, cloud, story, { locale: 'kk', cloudConsent: true, memoryReview: true })
  assert.equal(sent.text.trim(), 'Түсіндім.')
  assert.equal(calls.length, 2)
  assert.match(calls[1].instructions, /For project use value as the exact project name/)
  assert.ok(!storage.getTurn(cloud, sent.turnId)?.output.includes('mansur-memory'))
  const proposals = pending(core)
  assert.equal(proposals.length, 8)
  assert.equal(new Set(proposals.map(({ batchId }) => batchId)).size, 1)
  assert.equal(core.exportMemory(owner).entries.length, 0)
  assert.doesNotMatch(JSON.stringify(proposals), /Алматы|яхта|пароль/)
  assert.deepEqual(proposals.find(({ draft }) => draft.category === 'projects')?.draft.project,
    { goal: 'учёта воды', stage: 'черновик прототипа', completed: '', decisions: '', next: '', issues: '' })
  assert.equal(core.resolveMemoryProposals(owner, proposals.map(({ id }) => id), true, true, true).saved, 8)
  const local = core.create(owner).id
  assert.match((await turn(core, local, 'Менің атым кім?', { locale: 'kk' })).text, /Айдар/)
  assert.match((await turn(core, local, 'Мен қайда тұрамын?', { locale: 'kk' })).text, /Көкшетау/)
  assert.match((await turn(core, local, 'Жоба Сарыарқа қай кезеңде?', { locale: 'kk' })).text, /черновик прототипа/)

  const recall = core.create(owner, luna, true).id
  const ask = 'Менің қызығушылықтарым қандай?'
  assert.match((await turn(core, recall, ask, { locale: 'kk', cloudConsent: true })).text, /балық аулау/)
  const fishing = core.exportMemory(owner).entries.find(({ concept }) => concept === 'interest:fishing')!
  core.saveMemory(owner, { ...fishing, cloudAllowed: true, confirmed: true }, fishing.id)
  assert.match((await turn(core, recall, ask, { locale: 'kk', cloudConsent: true })).text, /балық аулау/)
  core.setMemoryPolicy(owner, { enabled: true, cloudAllowed: true, confirmed: true })
  assert.match((await turn(core, recall, ask, { locale: 'kk' })).text, /балық аулау/)
  assert.equal(calls.length, 2)
  assert.equal((await turn(core, recall, ask, { locale: 'kk', cloudConsent: true })).text, 'Сіз балық аулауды ұнатасыз.')
  assert.deepEqual(calls.map(({ path, model }) => [path, model]), [
    ['/v1/responses/input_tokens', luna], ['/v1/responses', luna], ['/v1/responses/input_tokens', luna], ['/v1/responses', luna],
  ])
  const final = calls[3]
  assert.equal(final.store, false)
  assert.equal(final.input.length, 2)
  assert.match(final.input[0].content, /MANSUR_MEMORY_DATA\n.*interest:fishing.*балық аулауға/)
  assert.doesNotMatch(JSON.stringify(final.input), /Айдар|Көкшетау|Сарыарқа|изумруд/)
  assert.equal(final.input[1].content, ask)
  assert.ok(storage.billing.report(id).day.costNanos > 0)
  storage.billing.setLimits(id, { requestCents: 0, dayCents: 100, monthCents: 500 })
  await assert.rejects(turn(core, recall, ask, { locale: 'kk', cloudConsent: true }), { code: 'budget_limit' })
  assert.equal(calls.length, 4)
})
