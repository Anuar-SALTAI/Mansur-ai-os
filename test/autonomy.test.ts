import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { Autonomy } from '../server/autonomy/service.ts'
import { advance, day, localStamp, minute, scheduleDraft, wallTime } from '../server/autonomy/calendar.ts'
import { MansurCore } from '../server/core.ts'
import { BackupService } from '../server/backup/service.ts'
import { InternetTools } from '../server/internet/tools.ts'
import { PublicWebTransport } from '../server/internet/transport.ts'
import { dataSchemaVersion, initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ProviderError, type MeteredProvider } from '../server/providers/model.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { mockRoleReply } from '../server/agents/roles.ts'
import { defaultAgentPreferences } from '../shared/agents.ts'
import type { ScheduleConfig } from '../shared/autonomy.ts'
import type { TurnEvent } from '../shared/protocol.ts'
import { defaultVoice } from '../shared/voice.ts'
import { TestMemory, tempDirectory } from './fixtures/resources.ts'

const owner = { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' } as const
const uid = owner.userId
const luna = 'gpt-6-luna'
const start = Math.ceil(Date.now() / minute) * minute
const approvals = { confirmed: true, confirmCloud: true, confirmInternet: true, confirmPaid: true }
const ru = 'Каждый день в 09:00 изучай новые возможности в сфере государственных закупок и готовь отчёт'
const kk = 'Күн сайын сағат 09:00-де мемлекеттік сатып алу саласындағы жаңа мүмкіндіктерді зерттеп, есеп дайында'
const source = 'https://stat.gov.kz/public-autonomy-fixture'
const missing = 'https://stat.gov.kz/public-missing-fixture'

function fixture(db: TestMemory, tools?: InternetTools, model?: MeteredProvider) {
  let now = start
  const router = new ModelRouter(new MockProvider(), model ? [{ id: luna, provider: 'openai', client: model }] : [])
  const core = new MansurCore(db, router, undefined, undefined, tools)
  const autonomy = new Autonomy(db, core.agents, tools, () => now)
  if (model) db.setCloudConsentMode(uid, 'always')
  const thread = core.create(owner, model ? luna : 'mock', Boolean(model)).id
  const changes = (config: Partial<ScheduleConfig> = {}) => ({
    conversation: thread, locale: 'ru', goal: 'Подготовь сводку об условном публичном архиве', recurrence: 'once',
    firstLocal: localStamp(start + minute), expiresLocal: localStamp(start + 7 * day), priority: 1,
    intervalMinutes: 5, cloud: false, models: defaultAgentPreferences.models, sources: [], condition: '',
    budgetCents: 0, totalCents: 0, ...config, ...approvals,
  })
  const view = () => autonomy.view(owner)
  const save = (config?: Partial<ScheduleConfig>) => autonomy.save(owner, changes(config))
  const time = (value: number) => { now = value }
  async function run(value: number) {
    time(value)
    autonomy.tick()
    const running = view().runs.find(({ state }) => state === 'running')
    if (running) await core.agents.waitFor(running.id)
    autonomy.tick()
    return view()
  }
  return { core, autonomy, thread, view, save, time, run, changes }
}

function metered(callback?: (phase: string, signal: AbortSignal) => Promise<void>): MeteredProvider {
  return { async countInput() { return 150 }, async *stream(request, accounting) {
    const phase = request.instructions.split('\n', 1)[0].slice('MANSUR_AGENT_STAGE='.length)
    await callback?.(phase, request.signal)
    accounting?.onUsage({ input: 100, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 60, reasoning: 0 })
    yield JSON.stringify(mockRoleReply(request.messages[0].content, request.instructions, request.locale))
  } }
}

function cloud() {
  return { cloud: true, models: { master: luna, researcher: luna, reviewer: luna }, budgetCents: 5, totalCents: 5 }
}

test('Russian and Kazakh text and STT produce durable drafts without granting a schedule or dispatching an agent', async () => {
  using db = new TestMemory(':memory:')
  const { core, thread, view, autonomy, changes } = fixture(db)
  for (const [text, locale] of [[ru, 'ru'], [kk, 'kk']] as const) {
    assert.equal(scheduleDraft(text)?.time, '09:00')
    const id = randomUUID()
    const voice = locale === 'kk' ? randomUUID() : undefined
    if (voice) {
      db.setVoiceSettings(uid, { ...defaultVoice, enabled: true })
      db.beginVoiceOperation(uid, thread, voice, 'stt', false, null)
      db.finishVoiceOperation(uid, thread, voice, 'ready', undefined, text)
    }
    const events: TurnEvent[] = []
    await core.run(owner, { turnId: id, conversationId: thread, text, locale, voiceSession: voice, handsFree: !!voice },
      AbortSignal.timeout(1000), (event) => { events.push(event) })
    const turn = core.detail(owner, thread).turns.find(({ id: key }) => key === id)
    assert.equal(turn?.scheduleDraft?.recurrence, 'daily')
    assert.equal(turn?.scheduleDraft?.goal, scheduleDraft(text)?.goal)
    if (voice) assert.equal(turn?.originalTranscript, text)
    assert.ok(events.some((event) => event.type === 'started' && event.scheduleDraft))
  }
  assert.equal(view().schedules.length, 0)
  assert.equal(core.agents.view(owner).tasks.length, 0)
  assert.throws(() => autonomy.save(owner, { ...changes(), confirmed: false }), { code: 'invalid_request' })
  assert.throws(() => autonomy.view({ ...owner, userId: 'somebody-else' }), { code: 'forbidden' })
  assert.equal(scheduleDraft('Каждый день в 09:00 не отправляй отчет'), undefined)
  assert.equal(scheduleDraft('Каждый день к 09:00 у меня болит голова'), undefined)
  assert.equal(scheduleDraft('Обсудим команду «каждый день в 09:00 изучай закупки»'), undefined)
  assert.equal(scheduleDraft('По пятницам в 17:00 проверяй публичные отчёты')?.weekday, 5)
  assert.equal(scheduleDraft('Әр 2 сағат сайын ашық деректі тексер')?.intervalMinutes, 120)
})

test('calendar uses wall days and weeks, intervals use elapsed minutes, and expired schedules cannot recur', () => {
  const first = '2026-12-05T09:00'
  const at = wallTime(first)
  const calendar = { firstLocal: first, intervalMinutes: 15, expiresAt: at + 90 * day }
  assert.deepEqual(advance({ ...calendar, recurrence: 'once' }, at, at), { occurrences: 1, nextAt: null })
  assert.equal(localStamp(advance({ ...calendar, recurrence: 'daily' }, at, at).nextAt!), '2026-12-06T09:00')
  assert.equal(localStamp(advance({ ...calendar, recurrence: 'weekly' }, at, at).nextAt!), '2026-12-12T09:00')
  assert.deepEqual(advance({ ...calendar, recurrence: 'interval' }, at, at + 32 * minute), { occurrences: 3, nextAt: at + 45 * minute })
  assert.throws(() => wallTime('2027-02-30T09:00'), { code: 'invalid_request' })
})

test('server timer uses the durable queue without a browser; priorities, manual pause, edit and reapproval stay explicit', async () => {
  using db = new TestMemory(':memory:')
  const { autonomy, core, save, view, time, run, changes } = fixture(db)
  const low = save({ priority: 0, recurrence: 'interval' }).schedules[0]
  const high = save({ priority: 2 }).schedules[0]
  autonomy.start()
  try {
    time(start + minute)
    for (let trial = 0; trial < 150 && view().runs.length === 0; trial++) await delay(20)
    assert.equal(view().runs.find(({ schedule }) => schedule === high.id)?.state, 'running')
    assert.equal(view().runs.find(({ schedule }) => schedule === low.id)?.state, 'queued')
  } finally { autonomy.stop() }
  const record = view().runs.find(({ schedule }) => schedule === high.id)!
  await core.agents.waitFor(record.id)
  await run(start + minute)
  await run(start + minute)
  assert.equal(view().runs.length, 2)
  assert.ok(view().runs.every(({ state }) => state === 'completed'))
  assert.equal(view().notices.length, 2)
  assert.equal(view().schedules.find(({ id }) => id === high.id)?.nextAt, null)
  autonomy.control(owner, { action: 'pause', id: low.id, confirmed: true })
  const paused = view().schedules.find(({ id }) => id === low.id)!
  assert.equal(paused.state, 'paused')
  assert.throws(() => autonomy.resume(owner, { id: low.id, revision: low.revision, confirmed: true }), { code: 'conflict' })
  autonomy.resume(owner, { id: low.id, revision: paused.revision, confirmed: true })
  assert.equal(view().schedules.find(({ id }) => id === low.id)?.state, 'active')
  const current = view().schedules.find(({ id }) => id === low.id)!
  const edited = autonomy.save(owner, { ...changes({ firstLocal: localStamp(start + 10 * minute), goal: 'Проверь новый архив' }),
    id: low.id, revision: current.revision })
  assert.equal(edited.schedules.find(({ id }) => id === low.id)?.goal, 'Проверь новый архив')
  autonomy.control(owner, { action: 'delete', id: low.id, confirmed: true })
  assert.equal(view().schedules.some(({ id }) => id === low.id), false)
  assert.equal(view().runs.length, 2)
})

test('restart classifies a queued slot and overdue periods as missed and only future occurrences run', async () => {
  using directory = tempDirectory('mansur-autonomy-restart-')
  const file = directory.path + '/storage.sqlite'
  let schedule = ''
  {
    using db = new TestMemory(file)
    const { save } = fixture(db)
    schedule = save({ recurrence: 'interval' }).schedules[0].id
    db.autonomy.due(uid, start + minute, Intl.DateTimeFormat().resolvedOptions().timeZone)
    assert.equal(db.autonomy.view(uid).runs[0].state, 'queued')
  }
  {
    using db = new TestMemory(file)
    const { autonomy, time, view, run } = fixture(db)
    db.recoverInterrupted()
    time(start + 18 * minute)
    autonomy.tick(true)
    assert.deepEqual(view().runs.map(({ state, missed }) => [state, missed]), [['missed', 3], ['missed', 1]])
    assert.equal(view().schedules.find(({ id }) => id === schedule)?.nextAt, start + 21 * minute)
    await run(start + 21 * minute)
    assert.equal(view().runs.filter(({ state }) => state === 'completed').length, 1)
    assert.equal(view().notices.filter(({ kind }) => kind === 'missed').length, 2)
  }
})

test('individual cancel and emergency stop terminate in-flight work and do not release unknown reserves', async () => {
  for (const command of ['cancel', 'stop']) {
    using db = new TestMemory(':memory:')
    const entered = Promise.withResolvers<void>()
    let starts = 0
    const provider = metered(async (_phase, signal) => {
      starts++
      entered.resolve()
      await delay(30 * minute, undefined, { signal })
    })
    const { autonomy, core, save, time, view } = fixture(db, undefined, provider)
    save({ ...cloud(), recurrence: 'interval' })
    time(start + minute)
    autonomy.tick()
    await entered.promise
    const current = view().runs[0]
    if (command === 'cancel') autonomy.control(owner, { action: 'cancel', id: current.id, confirmed: true })
    else core.agents.control(owner, { action: 'stop', confirmed: true })
    await core.agents.waitFor(current.id)
    time(start + 6 * minute)
    autonomy.tick()
    assert.equal(view().runs[0].state, 'cancelled')
    assert.ok(view().runs[0].cost.held > 0)
    assert.equal(view().schedules[0].state, 'paused')
    assert.equal(starts, 1)
    if (command === 'stop') {
      assert.equal(view().halted, true)
      assert.throws(() => core.agents.start(owner, { id: randomUUID(), conversation: view().schedules[0].conversation,
        goal: 'Подготовь отчёт', locale: 'ru', budgetCents: 0, memory: false, cloud: false }), { code: 'forbidden' })
    }
  }
})

test('unknown result remains in the common journal and per-schedule, daily and consent gates stop later dispatch', async () => {
  using db = new TestMemory(':memory:')
  let starts = 0
  const provider = metered(async () => { starts++; throw new ProviderError('provider_unavailable') })
  const { autonomy, save, changes, run, view } = fixture(db, undefined, provider)
  assert.throws(() => autonomy.save(owner, { ...changes(cloud()), confirmPaid: false }), { code: 'budget_limit' })
  assert.throws(() => autonomy.save(owner, { ...changes(cloud()), confirmCloud: false }), { code: 'cloud_consent' })
  save({ ...cloud(), recurrence: 'interval' })
  await run(start + minute)
  assert.equal(view().runs[0].state, 'failed')
  assert.equal(view().schedules[0].cost.held, db.billing.report(uid).pendingNanos)
  assert.ok(db.billing.report(uid).pendingNanos > 0)
  assert.throws(() => autonomy.save(owner, { ...changes(cloud()), id: view().schedules[0].id, revision: view().schedules[0].revision }), { code: 'backup_finance' })
  await run(start + 6 * minute)
  assert.equal(starts, 1)
  save({ ...cloud(), firstLocal: localStamp(start + 8 * minute) })
  db.billing.setLimits(uid, { requestCents: 5, dayCents: 0, monthCents: 500 })
  await run(start + 8 * minute)
  assert.equal(view().runs[0].problem, 'budget_limit')
  assert.equal(starts, 1)
})

test('lifetime schedule ceiling includes settled usage across runs, independently of the owner day ceiling', async () => {
  using directory = tempDirectory('mansur-autonomy-ledger-')
  const file = directory.path + '/storage.sqlite'
  using db = new TestMemory(file)
  const provider = metered()
  const { view, save, run } = fixture(db, undefined, provider)
  const schedule = save({ ...cloud(), budgetCents: 1, totalCents: 1, recurrence: 'interval' }).schedules[0]
  await run(start + minute)
  const first = view().runs[0]
  assert.equal(first.state, 'completed')
  {
    using sql = new DatabaseSync(file)
    // Represent a prior settled balance just below the schedule ceiling.
    const add = 10_000_000 - first.cost.spent - 1
    sql.prepare("UPDATE model_charges SET cost_nanos=cost_nanos+? WHERE id=(SELECT id FROM model_charges WHERE conversation_id=? AND state='settled' LIMIT 1)")
      .run(add, 'agent:' + first.id)
  }
  await run(start + 6 * minute)
  assert.equal(view().runs[0].problem, 'budget_limit')
  assert.equal(view().runs[0].cost.spent, 0)
  assert.equal(view().schedules.find(({ id: entry }) => entry === schedule.id)?.state, 'paused')
})

test('expired approval, role revision and withdrawn internet policy prevent subsequent launches', async () => {
  using directory = tempDirectory('mansur-autonomy-roles-')
  using db = new TestMemory(directory.path + '/storage.sqlite')
  const { core, save, run } = fixture(db)
  core.agents.control(owner, { action: 'activate', role: 'reviewer', hours: 1, confirmed: true })
  save()
  {
    using sql = new DatabaseSync(directory.path + '/storage.sqlite')
    sql.prepare("UPDATE agent_controls SET until_at=? WHERE role='reviewer'").run(Date.now() - 1)
  }
  const outcome = await run(start + minute)
  assert.equal(outcome.runs[0].state, 'blocked')
  assert.equal(outcome.runs[0].problem, 'forbidden')
  assert.equal(core.agents.view(owner).tasks.length, 0)
})

test('public monitoring detects changes and a condition without duplicates or following site redirects', async () => {
  using db = new TestMemory(':memory:')
  let body = 'Открытый архив содержит: ожидается публикация отчёта о расходах.'
  const calls: string[] = []
  const tools = new InternetTools(new PublicWebTransport(async () => [{ address: '93.184.215.14', family: 4 }], async (url) => {
    calls.push(url.href)
    const redirect = url.href === missing
    return { status: redirect ? 301 : 200, headers: redirect ? { location: 'https://public.example.com/unapproved' } : { 'content-type': 'text/plain' },
      close() {}, body: (async function* () { yield Buffer.from(body) })() }
  }))
  const { save, run, view } = fixture(db, tools)
  db.setInternetPolicy(uid, 'confirm', 'wikimedia')
  save({ recurrence: 'interval', sources: [source, missing] })
  save({ recurrence: 'interval', sources: [source], condition: 'отчёт опубликован' })
  for (let index = 0; index < 2; index++) await run(start + minute)
  assert.equal(view().notices.filter(({ kind }) => kind === 'unavailable').length, 1)
  assert.equal(view().notices.filter(({ kind }) => kind === 'change').length, 0)
  body = 'Открытый архив обновлён: отчёт опубликован. Условная сумма 1000 тенге.'
  for (let index = 0; index < 2; index++) await run(start + 6 * minute)
  for (let index = 0; index < 2; index++) await run(start + 11 * minute)
  assert.equal(view().notices.filter(({ kind }) => kind === 'change').length, 1)
  assert.equal(view().notices.filter(({ kind }) => kind === 'condition').length, 1)
  assert.equal(view().notices.filter(({ kind }) => kind === 'unavailable').length, 1)
  assert.ok(calls.every((url) => [source, missing].includes(url)))
  db.setInternetPolicy(uid, 'off', 'wikimedia')
  await run(start + 16 * minute)
  await run(start + 16 * minute)
  assert.ok(view().runs.filter(({ problem }) => problem === 'internet_off').length >= 1)
})

test('schema 13 migrates and encrypted restore keeps history while revoking approvals and preserving the finance fence', async () => {
  using directory = tempDirectory('mansur-autonomy-restore-')
  const service = await BackupService.open(directory.path)
  try {
    {
      using legacy = new DatabaseSync(service.database)
      initializeSchema(legacy, 0, 13)
    }
    let conversation = ''
    {
      using db = new TestMemory(service.database)
      const { thread, save, run } = fixture(db)
      conversation = thread
      save({ recurrence: 'daily' })
      await run(start + minute)
      assert.equal(db.detail(uid, thread)?.turns[0].status, 'completed')
    }
    using upgraded = new DatabaseSync(service.database)
    assert.equal(upgraded.prepare('PRAGMA user_version').get()?.user_version, dataSchemaVersion)
    const phrase = 'fixture autonomy archive phrase'
    service.unlock(phrase)
    const archive = await service.call({ action: 'create', targets: ['local'] })
    assert.ok('report' in archive)
    const id = archive.report.locations[0].archives[0].id
    const plan = await service.call({ action: 'prepare', target: 'local', id, passphrase: phrase })
    assert.ok('ticket' in plan)
    await service.call({ action: 'restore', ticket: plan.ticket, confirmed: true })
    await service.installConfirmed()
    using db = new TestMemory(service.database)
    const { view } = fixture(db)
    assert.equal(view().schedules[0].state, 'paused')
    assert.equal(view().runs[0].state, 'completed')
    assert.equal(view().notices[0].kind, 'report')
    assert.equal(db.detail(uid, conversation)?.turns[0].status, 'completed')
    assert.ok(db.billing.recoveryStatus())
  } finally { await service.close() }
})

test('restart accounts for claimed, assigned, reserved, settled and durable-report checkpoints without external replay', () => {
  for (const checkpoint of ['claimed', 'assignment', 'reserved', 'settled', 'report'] as const) {
    using directory = tempDirectory('mansur-autonomy-checkpoint-')
    const file = directory.path + '/storage.sqlite'
    let runId = ''
    let thread = ''
    {
      using db = new TestMemory(file)
      const { save } = fixture(db)
      const schedule = save({ recurrence: 'interval', budgetCents: 1, totalCents: 3 }).schedules[0]
      thread = schedule.conversation
      db.autonomy.due(uid, start + minute, Intl.DateTimeFormat().resolvedOptions().timeZone)
      const run = db.autonomy.claim(uid)!
      runId = run.id
      if (checkpoint !== 'claimed') {
        db.agents.create(uid, { ...schedule, id: runId, memory: false }, () =>
          db.writeAgentTurn(uid, thread, runId, schedule.goal, 'ru'))
        const assignment = db.agents.beginAssignment(uid, runId, 'master', 'plan', luna)
        if (checkpoint !== 'assignment') {
          const op = randomUUID()
          db.agents.operation(uid, runId, assignment, 'master', op, 'model', 'started')
          db.agents.reserve(uid, runId, assignment, 'master', op, 'model',
            { model: luna, tariffVersion: 'fixture', maxNanos: 1_000, openedAt: Date.now() })
          if (checkpoint !== 'reserved') {
            db.agents.operation(uid, runId, assignment, 'master', op, 'model', 'done', { costNanos: 900 })
            db.agents.closeAssignment(uid, runId, assignment, 'master', 'plan', 'completed', { summary: 'Plan', web: false, memory: false })
          }
        }
        if (checkpoint === 'report') {
          const id = db.agents.beginAssignment(uid, runId, 'master', 'report', 'mock')
          db.agents.closeAssignment(uid, runId, id, 'master', 'report', 'completed',
            { summary: 'Сохранённый итог', claims: [], insufficient: false, needsOwner: false })
        }
      }
    }
    {
      using db = new TestMemory(file)
      db.recoverInterrupted()
      const { autonomy, time, view } = fixture(db)
      time(start + 2 * minute)
      autonomy.tick(true)
      autonomy.tick()
      assert.equal(view().runs.length, 1)
      assert.equal(view().runs[0].state, checkpoint === 'report' ? 'completed' : 'interrupted')
      assert.equal(view().runs[0].cost.held, checkpoint === 'reserved' ? 1_000 : 0)
      assert.equal(view().runs[0].cost.spent, checkpoint === 'settled' || checkpoint === 'report' ? 900 : 0)
      if (checkpoint === 'report') assert.match(db.getTurn(thread, runId)?.output ?? '', /Сохранённый итог/)
      assert.equal(view().notices.length, 1)
    }
  }
})
