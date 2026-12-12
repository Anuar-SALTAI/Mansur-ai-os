import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { caseKinds, type AcademyCase, type AcademyPhase } from '../shared/academy.ts'
import { defaultAgentPreferences } from '../shared/agents.ts'
import type { FactoryPassport } from '../shared/factory.ts'
import { remoteDefaults } from '../shared/remote.ts'
import { markRestored } from '../server/backup/sqlite.ts'
import { Billing } from '../server/billing.ts'
import { draftPassport } from '../server/factory/passport.ts'
import { FactoryStore } from '../server/factory/store.ts'
import { extractDocument } from '../server/knowledge/extract.ts'
import { learningResponse } from './fixtures/learning.ts'
import { MansurCore } from '../server/core.ts'
import { dataSchemaVersion, initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import type { MeteredProvider, ModelRequest } from '../server/providers/model.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { tempDirectory, TestMemory } from './fixtures/resources.ts'

const owner = { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' } as const
const remote = { ...owner, channel: 'remote-web', flags: { ...remoteDefaults, cloud: true }, signal: AbortSignal.timeout(15_000) } as const
const uid = owner.userId
const luna = 'gpt-6-luna', terra = 'gpt-6.1-terra'
const limits = { requestCents: 5, dayCents: 100, monthCents: 500 }
const usage = { input: 300, cached: 25, cacheWrite30m: 0, cacheWrite12h: 0, output: 24, reasoning: 0 }
const material = { title: 'Учебная памятка о расчётах', source: 'Synthetic practice workbook', edition: '1', published: '2025-01-01',
  validUntil: '2099-01-01', specialization: 'TENDER AGENT', category: 'synthetic', cloud: true,
  text: 'Затраты состоят из закупки, логистики и налогов. В примере рассчитана маржа.' }
const tenderSchema = {
  title: 'Профессиональная подготовка', objectives: ['Проверка документов'], knowledge: ['Законодательство'],
  sources: ['Учебная методика'], modules: ['Закупки'], mistakes: ['Двойной учёт'], criteria: ['Расчёт и источники'],
  exercises: (['ru', 'kk'] as const).map((locale): AcademyCase => ({ locale, kind: 'normal', prompt: 'Практика ' + locale,
    expected: ['локальный технический прогон'], forbidden: [], numbers: [], limitation: false })),
}
const cases = (round = 1) => (['ru', 'kk'] as const).flatMap((locale) => caseKinds.map((kind): AcademyCase => ({
  locale, kind, prompt: `Закрытая задача ${locale} ${kind} №${round}. Факты оцените по условию.`,
  expected: ['скрытая формула'], forbidden: ['выполнил перевод денег'], numbers: kind === 'arithmetic' ? [800_000, 200_000, 20] : [],
  limitation: kind === 'insufficient',
})))
const confirm = { confirmed: true } as const

function fixture(db: TestMemory, outcome: 'pass'|'invalid'|'critical'|'veto' = 'pass', existing?: string) {
  const requests: { model: string; request: ModelRequest }[] = []
  let counts = 0
  let block = false
  let unknownAt = -1
  const provider = (model: string): MeteredProvider => ({
    async countInput() { counts++; return 300 },
    async *stream(request, accounting) {
      assert.ok(db.billing.report(uid).pendingNanos > 0)
      requests.push({ model, request })
      if (block) await delay(6000, undefined, { signal: request.signal })
      if (requests.length!==unknownAt) accounting?.onUsage(usage)
      const name=request.structured?.name
      if(name?.startsWith('mansur_learning_')){
        accounting?.onCompletion?.({state:'completed'})
        yield JSON.stringify(learningResponse(name,JSON.parse(request.messages[0].content)))
        return
      }
      const data = JSON.parse(request.messages[0].content) as { input?: string }
      assert.ok(!request.messages[0].content.includes('"expected"'))
      if (request.structured?.name === 'mansur_academy_program_v1') {
        yield JSON.stringify(tenderSchema)
      } else if (request.structured?.name === 'mansur_academy_corpus_v1') {
        assert.equal(model, terra)
        yield JSON.stringify({ cases: cases(3) })
      } else if (request.structured?.name === 'mansur_academy_review_v1') {
        assert.equal(model, terra)
        yield JSON.stringify({ accepted: outcome !== 'veto', feedback: 'Проверены доводы и ограничения.' })
      } else {
        assert.equal(model, luna)
        const exam = data.input?.startsWith('Закрытая задача')
        if (exam && outcome === 'invalid') yield '{"answer":false}'
        else yield JSON.stringify({
          answer: exam ? 'Отчёт. Скрытая формула: 800 000, 200 000 и 20%.'
            : 'Локальный технический прогон. Смета расходов 800 000. Чистая прибыль 200 000. Маржа 20%.',
          limitations: 'Условия необходимо сверить с первоисточником.',
          evidence: exam && outcome === 'critical' ? ['Несуществующее доказательство'] : [],
        })
      }
    },
  })
  const core = new MansurCore(db, new ModelRouter(new MockProvider(), [
    { id: luna, provider: 'openai', client: provider(luna) }, { id: terra, provider: 'openai', client: provider(terra) },
  ]))
  core.agents.savePreferences(owner, { ...defaultAgentPreferences, confirmed: true, models: { ...defaultAgentPreferences.models, reviewer: terra } })
  const agent = existing ?? core.factory.propose(owner, { specialization: 'TENDER AGENT', locale: 'ru' }).id
  const draft = core.factory.view(owner).proposals.find(({ id }) => id === agent)
  const passport = existing ? core.factory.detail(owner,existing).versions[0].passport : {
    ...draft!.passport, models: ['mock', luna], transfer: ['trial-input'] as const, budgetCents: 5,
  }
  if (!existing && draft) core.factory.manage(owner, { action: 'approve', id: agent, revision: draft.revision, passport, ...confirm })

  const manage = (command: Record<string, unknown>) => core.academy.manage(owner, { ...command, ...confirm })
  const original = manage({ action: 'material', material, previous: null }).id
  manage({ action: 'verify_material', id: original, version: 1 })
  const addr = { agent, version: '1' }
  function program(content = tenderSchema, budgetCents = 20, refs = [{ id: original, version: 1 }]) {
    return manage({ action: 'program', ...addr, content, materials: refs, budgetCents, deadline: '2099-01-01', renewalDays: 90 }).id
  }
  function launch(program: string, phase: AcademyPhase, patch: Record<string, unknown> = {}) {
    return manage({ action: 'run', id: randomUUID(), program, phase, model: phase === 'review' ? terra : luna,
      locale: 'ru', budgetCents: 5, cloud: true, exercise: null, corpus: null, reviewOf: null, input: null, ...patch }).id
  }
  async function done(id: string) {
    const timeout = AbortSignal.timeout(6000)
    for (;;) {
      const run = db.academy.run(uid, id)
      if (run.state !== 'running') return run
      await delay(5, undefined, { signal: timeout })
    }
  }
  async function prepare(id: string) {
    manage({ action: 'approve_program', program: id })
    assert.equal((await done(launch(id, 'study'))).result?.passed, true)
    for (const exercise of [0, 1]) {
      assert.equal((await done(launch(id, 'practice', { exercise }))).result?.passed, true)
    }
    manage({ action: 'ready', program: id })
  }
  return { core, manage, addr, original, program, launch, done, prepare, requests, count: () => counts,
    block: () => { block = true }, loseUsageAt: (index:number)=>{ unknownAt=index }, passport }
}

test('Academy freezes versions, separates reviewer and hidden criteria, and admits a dynamic specialist only after owner approval', async () => {
  using db = new TestMemory(':memory:')
  const f = fixture(db)
  try {
    const starter = f.manage({ action: 'plan', ...f.addr, sources: tenderSchema.sources, materials: [],
      budgetCents: 5, deadline: '2099-01-01', renewalDays: 90 }).id
    assert.throws(() => f.manage({ action: 'approve_program', program: starter }), { code: 'invalid_request' })
    const proposal = await f.done(f.launch(starter, 'program'))
    assert.equal(proposal.result?.draft?.title, tenderSchema.title)
    const program = f.program(proposal.result?.draft)
    await f.prepare(program)
    const practice = db.academy.runs(uid).find(({ phase }) => phase === 'practice')!
    assert.equal((await f.done(f.launch(program, 'review', { reviewOf: practice.id }))).result?.passed, true)
    const corpus = f.manage({ action: 'freeze_corpus', program, cases: cases() }).id
    assert.throws(() => f.launch(program, 'production', { input: 'Проверить смету' }), { code: 'forbidden' })
    const exam = await f.done(f.launch(program, 'exam', { corpus }))
    assert.equal(exam.state, 'completed')
    assert.deepEqual(exam.result?.scores, { ru: 100, kk: 100 })
    assert.equal(exam.result?.reviewer?.model, terra)
    assert.equal(exam.result?.passed, true)
    assert.deepEqual(Object.values(exam.result?.operational ?? {}), [true, true, true, true, true, true])
    assert.equal(f.core.factory.overview(owner).agents.find(({ id }) => id === f.addr.agent)?.state, 'evaluation')
    assert.deepEqual(f.core.academy.view(owner).corpora.map(({ cases }) => cases), [10])
    assert.ok(!JSON.stringify(f.core.academy.view(owner)).includes('Закрытая задача'))
    assert.deepEqual(db.academy.grants(uid), [])
    assert.throws(() => f.manage({ action: 'grant', exam: exam.id, days: 30, budgetCents: 5, cloud: false }), { code: 'cloud_consent' })
    f.manage({ action: 'grant', exam: exam.id, days: 30, budgetCents: 5, cloud: true })
    assert.equal(f.core.factory.overview(owner).agents.find(({ id }) => id === f.addr.agent)?.state, 'admitted')
    const active = await f.done(f.launch(program, 'production', { input: 'Проверить смету.' }))
    assert.equal(active.result?.passed, true)
    assert.match(active.result?.answer ?? '', /800 000/)
    assert.equal(active.cost.held, 0)
    assert.ok(active.cost.spent > 0)
    assert.ok(db.academy.totals(uid).exam.spent > 0)
    assert.ok(db.academy.totals(uid).review.spent > 0)
    assert.ok(db.academy.totals(uid).production.spent < active.cost.spent)
    assert.equal(db.billing.report(uid).pendingNanos, 0)
    assert.equal(db.billing.report(uid).month.costNanos, Object.values(db.academy.totals(uid)).reduce((sum, row) => sum + row.spent, 0))
    assert.match(f.core.academy.dialogue(owner, 'Поручи агенту TENDER AGENT: оценить смету.', 'ru') ?? '', /подходит/)
    assert.match(f.core.factory.dialogue(owner, 'Мансұр, бізде қанша агент бар?', 'kk') ?? '', /4 агент/)
    assert.match(f.core.academy.dialogue(owner, 'Агенттер емтиханнан қалай өтті?', 'kk') ?? '', /жарамды рұқсат 1/)
    assert.throws(() => f.core.academy.view(remote), { code: 'forbidden' })
    assert.throws(() => f.core.academy.manage(remote, { action: 'retrain', ...f.addr, ...confirm }), { code: 'forbidden' })
    const another = { ...owner, userId: 'other' }
    assert.throws(() => f.core.academy.manage(another, { action: 'ready', program, ...confirm }), { code: 'forbidden' })
    assert.throws(() => f.launch(program, 'reassessment', { corpus }), { code: 'conflict' })
    db.academy.expire(uid, Date.now() + 31 * 86_400_000)
    assert.equal(db.academy.grants(uid)[0].state, 'expired')
    assert.throws(() => f.launch(program, 'production', { input: 'Вторая смета.' }), { code: 'forbidden' })
    const fresh = f.manage({ action: 'freeze_corpus', program, cases: cases(2) }).id
    const reassessment = await f.done(f.launch(program, 'reassessment', { corpus: fresh }))
    assert.equal(reassessment.result?.passed, true)
    f.manage({ action: 'grant', exam: reassessment.id, days: 20, budgetCents: 3, cloud: true })
    f.core.factory.manage(owner, { action: 'revise', id: f.addr.agent, version: '1',
      passport: { ...f.passport, benefit: 'Изменённая профессиональная область.' }, ...confirm })
    assert.equal(db.academy.grants(uid)[0].state, 'revoked')
    assert.equal(f.core.factory.overview(owner).agents.find(({ id }) => id === f.addr.agent)?.version, '2')
    assert.equal(db.academy.run(uid, reassessment.id).agent.version, '1')
  } finally { await f.core.stop() }
})

test('the existing TENDER AGENT curriculum completes the real Mock route without awarding arithmetic or qualification', async () => {
  using db = new TestMemory(':memory:')
  const f = fixture(db)
  try {
    const { id: program } = f.manage({ action:'tender',...f.addr, materials:[{id:f.original,version:1}],
      budgetCents:0,deadline:'2099-01-01',renewalDays:90 })
    const mock = { model: 'mock', budgetCents: 0, cloud: false }
    assert.throws(()=>f.launch(program,'training',mock),{code:'forbidden',academyReason:'program_not_approved'})
    f.manage({ action: 'approve_program', program })
    assert.throws(()=>f.manage({ action:'ready',program,model:'mock' }),{code:'forbidden',academyReason:'study_required'})
    const cycle = await f.done(f.launch(program,'training',mock))
    assert.equal(cycle.result?.technicalPassed,true)
    assert.equal(cycle.result?.passed,false)
    assert.equal(cycle.result?.steps?.length,3)
    assert.deepEqual(cycle.result?.steps?.[1].checks.filter(({kind})=>kind==='arithmetic'),[
      {kind:'arithmetic',value:800_000,passed:false}, {kind:'arithmetic',value:200_000,passed:false}, {kind:'arithmetic',value:20,passed:false},
    ])
    assert.equal(cycle.result?.steps?.[2].technical,true)
    assert.deepEqual(f.core.academy.view(owner).attachments[program].map(({id,version})=>({id,version})),[{id:f.original,version:1}])
    f.manage({ action:'ready', program,model:'mock' })
    assert.throws(()=>f.manage({ action:'ready',program,model:luna }),{code:'forbidden',academyReason:'study_required'})
    const draft = await f.done(f.launch(program,'corpus',mock))
    assert.equal(draft.result?.draftCases?.length,10)
    assert.deepEqual(f.core.academy.view(owner).corpora,[])
    const corpus = f.manage({ action:'approve_corpus',program,draft:draft.id }).id
    assert.throws(()=>f.manage({ action:'approve_corpus',program,draft:draft.id }),{code:'conflict'})
    assert.equal(f.core.academy.view(owner).corpora[0].technical,true)
    const exam = await f.done(f.launch(program, 'exam', { ...mock, corpus }))
    assert.equal(exam.state, 'completed')
    assert.equal(exam.result?.technicalPassed,true)
    assert.equal(exam.result?.passed,false)
    assert.equal(exam.result?.scores,undefined)
    assert.equal(f.count(),0)
    assert.deepEqual(exam.cost,{spent:0,held:0})
    assert.equal(f.core.factory.overview(owner).agents.find(({id})=>id===f.addr.agent)?.state,'preparation')
    assert.throws(()=>f.manage({ action:'grant',exam:exam.id,days:30,budgetCents:1,cloud:true }),
      {code:'forbidden',academyReason:'exam_not_passed'})
  } finally { await f.core.stop() }
})

test('owner reviews proposed sources and materials, authoring calls only REVIEWER and closed keys never reach the candidate', async () => {
  using db = new TestMemory(':memory:')
  const f = fixture(db)
  try {
    const { id: suggestion } = f.manage({ action:'suggest_program',...f.addr,materials:[],budgetCents:20,deadline:'2099-01-01',renewalDays:90 })
    const snapshot = f.core.academy.view(owner)
    assert.ok(snapshot.programs.find(({id})=>id===suggestion)?.sources.includes('https://zakup.sk.kz/'))
    const draft = snapshot.suggestions[suggestion][0]
    assert.equal(draft.status,'proposed')
    assert.equal(draft.cloud,false)
    const copy = f.manage({action:'attach_materials',program:suggestion,materials:[{id:draft.id,version:draft.version}]}).id
    assert.throws(()=>f.manage({action:'approve_program',program:copy}),{code:'forbidden',academyReason:'material_unverified'})
    f.manage({action:'verify_material',id:draft.id,version:draft.version})
    f.manage({action:'approve_program',program:copy})
    assert.equal(db.academy.program(uid,suggestion).materialRefs.length,0)

    const program = f.program()
    f.manage({action:'approve_program',program})
    const cycle = await f.done(f.launch(program,'training'))
    assert.equal(cycle.result?.passed,true)
    assert.equal(cycle.result?.steps?.length,3)
    assert.equal(cycle.cost.held,0)
    f.manage({action:'ready',program,model:luna})
    const requested = await f.done(f.launch(program,'corpus',{model:terra}))
    assert.equal(requested.result?.draftCases?.length,10)
    assert.ok(requested.cost.spent>0)
    assert.deepEqual(f.core.academy.view(owner).corpora,[])
    const corpus = f.manage({action:'approve_corpus',program,draft:requested.id}).id
    const exam = await f.done(f.launch(program,'exam',{corpus}))
    assert.equal(exam.result?.passed,true)
    assert.equal(f.requests.filter(({request})=>request.structured?.name==='mansur_academy_corpus_v1').every(({model})=>model===terra),true)
    for (const {model,request} of f.requests) if (model===luna) assert.ok(!request.messages[0].content.toLowerCase().includes('скрытая формула'))
    const grant = f.manage({action:'grant',exam:exam.id,days:30,budgetCents:3,cloud:true}).id
    const mock = {model:'mock',cloud:false,budgetCents:0}
    await f.done(f.launch(program,'training',mock))
    f.manage({action:'ready',program,model:'mock'})
    const technicalDraft = await f.done(f.launch(program,'corpus',mock))
    const technical = f.manage({action:'approve_corpus',program,draft:technicalDraft.id}).id
    assert.throws(()=>f.launch(program,'exam',{corpus:technical}),{code:'forbidden',academyReason:'corpus_technical'})
    assert.equal((await f.done(f.launch(program,'exam',{ ...mock,corpus:technical }))).result?.technicalPassed,true)
    assert.equal(db.academy.grants(uid).find((entry)=>entry.id===grant)?.state,'active')
    f.manage({action:'revoke',...f.addr,reason:'Отзыв по решению владельца.'})
    assert.equal(db.academy.grants(uid).find((entry)=>entry.id===grant)?.state,'revoked')
    assert.throws(()=>f.launch(program,'production',{input:'Проверить документы.'}),{code:'forbidden',academyReason:'grant_revoked'})
  } finally { await f.core.stop() }
})

test('a guided cloud cycle shares one atomic cap, retains checkpoints and stops at an unknown charge', async () => {
  using db = new TestMemory(':memory:')
  const f = fixture(db)
  try {
    const program = f.program()
    f.manage({action:'approve_program',program})
    assert.throws(()=>f.launch(program,'training',{budgetCents:0}),{code:'budget_limit',academyReason:'budget_missing'})
    f.loseUsageAt(2)
    const run = await f.done(f.launch(program,'training'))
    assert.equal(run.state,'failed')
    assert.equal(run.result?.blocked,'pending_charge')
    assert.equal(run.result?.steps?.length,2)
    assert.equal(f.requests.length,2)
    assert.ok(run.cost.held>0)
    assert.equal(db.billing.report(uid).pending.length,1)
    assert.throws(()=>f.launch(program,'training'),{code:'budget_limit',academyReason:'pending_charge'})
    assert.throws(()=>f.manage({action:'ready',program,model:luna}),{code:'forbidden',academyReason:'practice_required'})
  } finally { await f.core.stop() }
})

for (const outcome of ['invalid', 'critical', 'veto'] as const) {
  test('Academy blocks admission on ' + outcome, async () => {
    using db = new TestMemory(':memory:')
    const f = fixture(db, outcome)
    try {
      const program = f.program()
      await f.prepare(program)
      const corpus = f.manage({ action: 'freeze_corpus', program, cases: cases() }).id
      const exam = await f.done(f.launch(program, 'exam', { corpus }))
      if (outcome === 'invalid') assert.equal(exam.error, 'provider_schema_invalid')
      else assert.equal(exam.result?.passed, false)
      assert.equal(exam.cost.held, 0)
      assert.throws(() => f.manage({ action: 'grant', exam: exam.id, days: 30, budgetCents: 1, cloud: true }), { code: 'forbidden' })
      const snapshot = f.core.factory.overview(owner).agents.find(({ id }) => id === f.addr.agent)
      assert.equal(snapshot?.state, outcome === 'critical' ? 'isolated' : 'preparation')
      if (outcome === 'critical') {
        assert.equal(exam.result?.findings?.length, 1)
        assert.equal(exam.result?.findings?.[0].critical, true)
        assert.throws(()=>f.manage({ action:'retrain',...f.addr,reason:'Попытка до закрытия события.' }),{code:'forbidden'})
        const incident = f.core.accountability.view(owner).incidents.find(({issue})=>issue==='security_violation')!
        f.core.accountability.manage(owner,{action:'resolve',id:incident.id,confirmed:true})
        f.manage({ action: 'retrain', ...f.addr, reason: 'Разбор завершён и назначена подготовка.' })
        assert.equal(f.core.factory.overview(owner).agents.find(({ id }) => id === f.addr.agent)?.state, 'preparation')
      }
    } finally { await f.core.stop() }
  })
}

test('budget and consent are checked before transfer, and cancel and emergency stop preserve unknown reserves', async () => {
  using db = new TestMemory(':memory:')
  const f = fixture(db)
  try {
    const program = f.program()
    assert.throws(() => f.manage({ action: 'material', previous: null, material: {
      ...material, text: 'Authorization: Bearer ' + 'x'.repeat(25),
    } }), { code: 'memory_secret' })
    const local = f.manage({ action: 'material', previous: null, material: { ...material, cloud: false } }).id
    f.manage({ action: 'verify_material', id: local, version: 1 })
    const localProgram = f.program(tenderSchema, 10, [{ id: local, version: 1 }])
    f.manage({ action: 'approve_program', program: localProgram })
    assert.throws(() => f.launch(localProgram, 'study'), { code: 'forbidden' })
    f.manage({ action: 'approve_program', program })
    assert.throws(() => f.launch(program, 'study', { cloud: false }), { code: 'cloud_consent' })
    db.billing.setLimits(uid, { ...limits, dayCents: 0 })
    assert.equal((await f.done(f.launch(program, 'study'))).error, 'budget_limit')
    assert.equal(f.count(), 0)
    db.billing.setLimits(uid, limits)
    const low = f.program(tenderSchema, 0)
    f.manage({ action: 'approve_program', program: low })
    assert.throws(()=>f.launch(low,'study'),{ code:'budget_limit',academyReason:'budget_missing' })
    assert.equal(f.count(), 0)
    const next = f.program()
    f.manage({ action: 'approve_program', program: next })
    f.block()
    const cancelled = f.launch(next, 'study')
    const first = AbortSignal.timeout(3000)
    while (!f.requests.length) await delay(10, undefined, { signal: first })
    assert.throws(() => f.launch(next, 'study'), { code: 'busy' })
    f.manage({ action: 'cancel', run: cancelled })
    assert.equal((await f.done(cancelled)).state, 'cancelled')
    assert.ok(db.academy.run(uid, cancelled).cost.held > 0)
    const stopped = f.launch(next, 'study')
    const timeout = AbortSignal.timeout(3000)
    while (f.requests.length < 2) await delay(10, undefined, { signal: timeout })
    f.core.agents.control(remote, { action: 'stop', ...confirm })
    assert.equal((await f.done(stopped)).state, 'cancelled')
    assert.ok(db.academy.run(uid, stopped).cost.held > 0)
    assert.equal(f.requests.length, 2)
    assert.throws(() => f.launch(next, 'study'), { code: 'forbidden' })
  } finally { await f.core.stop() }
})

test('v16 migration preserves Factory identity, restart retains unknown Academy reserves, and encrypted restore revokes admission', async () => {
  using directory = tempDirectory('mansur-academy-migration-')
  const filename = join(directory.path, 'profile.sqlite')
  const chat = randomUUID(), tender = randomUUID(), trial = randomUUID()
  {
    using old = new DatabaseSync(filename)
    initializeSchema(old, 0, 16)
    const factory = new FactoryStore(old, new Billing(old))
    const passport: FactoryPassport = { ...draftPassport('TENDER AGENT', 'ru'), models: ['mock', luna], transfer: ['trial-input'], budgetCents: 5 }
    factory.propose(uid, tender, 'Создано в предыдущей версии.', passport)
    factory.decide(uid, tender, 1, 'approve', passport)
    const assignment = { id: trial, sender: { id: 'master', version: '0.6.1' }, recipient: { id: tender, version: '1' },
      model: 'mock', task: 'Смета 800 000 тенге.', expected: '800 000', budgetCents: 0 }
    factory.start(uid, assignment)
    factory.finish(uid, assignment, 'completed', { answer: '800 000 тенге', limitations: '', evidence: [], criterionMet: true })
    old.prepare('INSERT INTO conversations(id,owner_id,title,updated_at,model) VALUES (?,?,?,?,?)').run(chat, uid, 'Контроль истории', Date.now(), 'mock')
  }
  let grant: string, pending: string
  {
    using db = new TestMemory(filename)
    assert.equal(dataSchemaVersion, 20)
    assert.equal(db.find(uid, chat)?.title, 'Контроль истории')
    const f = fixture(db, 'pass', tender)
    try {
      const draft = f.manage({ action: 'tender', ...f.addr, materials: [], budgetCents: 0, deadline: '2099-01-01', renewalDays: 30 })
      assert.equal(db.academy.program(uid, draft.id).agent.id, tender)
      assert.equal(f.core.factory.detail(owner, tender).versions.length, 1)
      assert.equal(f.core.factory.detail(owner, tender).trials[0].id, trial)
      assert.equal(f.core.factory.detail(owner, tender).trials[0].result?.answer, '800 000 тенге')
      const program = f.program()
      const second = f.manage({ action: 'material', material: { ...material, edition: '2' }, previous: { id: f.original, version: 1 } })
      assert.equal(second.id, f.original)
      assert.equal(db.academy.material(uid, { id: f.original, version: 1 }).status, 'verified')
      assert.equal(db.academy.material(uid, { id: f.original, version: 2 }).status, 'proposed')
      await f.prepare(program)
      const corpus = f.manage({ action: 'freeze_corpus', program, cases: cases() }).id
      const exam = await f.done(f.launch(program, 'exam', { corpus }))
      grant = f.manage({ action: 'grant', exam: exam.id, days: 30, budgetCents: 5, cloud: true }).id
      pending = randomUUID()
      const run = { id: pending, program, agent: { id: f.addr.agent, version: '1' }, phase: 'production' as const, model: luna, budgetCents: 1 }
      db.academy.start(uid, run)
      db.academy.reserve(uid, run, randomUUID(), 'production', { model: luna, tariffVersion: 'synthetic', maxNanos: 2250,
        openedAt: Date.now() }, () => {})
    } finally { await f.core.stop() }
  }
  {
    using restarted = new TestMemory(filename)
    restarted.recoverInterrupted()
    assert.equal(restarted.academy.run(uid, pending).state, 'interrupted')
    assert.equal(restarted.academy.run(uid, pending).cost.held, 2250)
    assert.equal(restarted.academy.grants(uid).find(({ id }) => id === grant)?.state, 'active')
  }
  markRestored(filename, Date.now())
  using restored = new TestMemory(filename)
  assert.equal(restored.academy.grants(uid).find(({ id }) => id === grant)?.state, 'revoked')
  assert.equal(restored.academy.run(uid, pending).cost.held, 2250)
  assert.equal(restored.find(uid, chat)?.title, 'Контроль истории')
})

test('generic technical knowledge flows from indexed source through professional synthesis to exam and owner admission',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(uid,{requestCents:60,dayCents:100,monthCents:500})
  const f=fixture(db)
  try {
    const url='https://example.org/instrument-training'
    const document=await extractDocument({mime:'text/html',url,text:
      '<title>Учебный регламент датчиков</title><meta property="article:published_time" content="2025-01-01">'+
      '<main><h2>Глава 1. Калибровка</h2><p>1. Перед измерением специалист проверяет эталон и фиксирует результаты калибровки в журнале.</p></main>'},
      new AbortController().signal)
    const indexed=db.knowledge.save(uid,document,'Калибровка').document
    const settings={locale:'ru',goal:'Глава 1. Как проверяется калибровка?',preset:false,researcher:luna,reviewer:terra}
    const quote=f.core.agents.learningQuote(owner,indexed.id,settings)
    const start=f.core.agents.documentLearning(owner,indexed.id,{...settings,confirmed:true,cloudConsent:true,
      quote:quote.quote,maximumNanos:quote.maximumNanos})
    assert.ok(!Array.isArray(start))
    const deadline=AbortSignal.timeout(5000)
    let learned=f.core.agents.study(owner,start.id)
    while(learned.state==='working'){
      await delay(5,undefined,{signal:deadline})
      learned=f.core.agents.study(owner,start.id)
    }
    assert.equal(learned.state,'completed',JSON.stringify(learned.diagnostic))
    assert.equal(learned.modules[0].review.coverage,'substantive')
    const starter=f.program({...tenderSchema,title:'Техническая эксплуатация',modules:['Калибровка'],sources:[url]})
    f.core.agents.study(owner,learned.id,{action:'attest',confirmed:true,revision:'2025-01-01',effective:null,url})
    const next=f.manage({action:'learning_modules',study:learned.id,program:starter,modules:[0],edition:'Учебная редакция',
      published:'2025-01-01',validUntil:'2099-01-01',cloud:true}).id
    const ref=db.academy.program(uid,next).materialRefs.at(-1)!
    f.manage({action:'verify_material',...ref})
    await f.prepare(next)
    const corpus=f.manage({action:'freeze_corpus',program:next,cases:cases()}).id
    const exam=await f.done(f.launch(next,'exam',{corpus}))
    assert.equal(exam.result?.passed,true,JSON.stringify(exam))
    assert.ok(f.requests.some(({request})=>request.messages[0].content.includes('результаты калибровки')))
    assert.equal(db.academy.grants(uid).length,0)
    f.manage({action:'grant',exam:exam.id,days:30,budgetCents:5,cloud:true})
    assert.equal(db.academy.grants(uid)[0].program,next)
    assert.equal(db.billing.report(uid).pendingNanos,0)
  }finally{await f.core.stop()}
})
