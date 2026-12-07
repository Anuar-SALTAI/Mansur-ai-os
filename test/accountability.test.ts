import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { Accountability } from '../server/accountability/service.ts'
import { Autonomy } from '../server/autonomy/service.ts'
import { markRestored } from '../server/backup/sqlite.ts'
import { MansurCore } from '../server/core.ts'
import { dataSchemaVersion, initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import type { MeteredProvider, ModelRequest } from '../server/providers/model.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { RemoteGateway } from '../server/remote/gateway.ts'
import { TelegramChannel } from '../server/remote/telegram.ts'
import type { TelegramTransport } from '../server/remote/telegram-api.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import type { FactoryPassport } from '../shared/factory.ts'
import { remoteDefaults } from '../shared/remote.ts'
import { TestMemory, tempDirectory } from './fixtures/resources.ts'

const owner = { userId:'local-owner',channel:'local-web',deviceId:'loopback' } as const
const remote = { ...owner,channel:'remote-web',flags:remoteDefaults,signal:AbortSignal.timeout(10_000) } as const
const uid = owner.userId
const luna = 'gpt-6-luna'
const confirmed = { confirmed:true } as const
function makeCore(db: TestMemory, mock = new MockProvider()) {
  const requests: ModelRequest[] = []
  const provider: MeteredProvider = {
    async countInput() { return 300 },
    async *stream(request, accounting) {
      requests.push(request)
      accounting?.onUsage({input:300,cached:0,cacheWrite30m:0,cacheWrite12h:0,output:24,reasoning:0})
      const payload = JSON.parse(request.messages[0].content) as { input:string }
      const revised = request.instructions.includes('verify each required criterion')
      yield JSON.stringify({answer:payload.input+(revised ? ' Результат подтверждения: 12.' : ''),limitations:'Данные требуют отдельной проверки.',evidence:[payload.input]})
    },
  }
  return { core:new MansurCore(db,new ModelRouter(mock,[{ id:luna,provider:'openai',client:provider }])), requests }
}
function createSpecialist(core: MansurCore) {
  const {id} = core.factory.propose(owner,{specialization:'TENDER AGENT',locale:'ru'})
  const proposal = core.factory.view(owner).proposals.find((entry)=>entry.id===id)!
  const passport: FactoryPassport = { ...proposal.passport,models:['mock',luna],transfer:['trial-input'],budgetCents:4 }
  core.factory.manage(owner,{action:'approve',id,revision:proposal.revision,passport,...confirmed})
  return { id,passport }
}
async function polling<T>(fn: () => T | undefined) {
  const timeout = AbortSignal.timeout(5000)
  for (;;) {
    const found = fn()
    if (found !== undefined) return found
    await wait(10,undefined,{signal:timeout})
  }
}
async function trial(core: MansurCore, id: string, version: string, cloud: boolean, expected: string) {
  const assignment = randomUUID()
  core.factory.manage(owner,{action:'trial',id,version,assignment,model:cloud ? luna : 'mock',
    task:'Подтверждённая сумма 12 тенге.',expected,locale:'ru',budgetCents:cloud ? 2 : 0,cloud,...confirmed})
  return polling(()=>{
    const run = core.factory.detail(owner,id).trials.find((entry)=>entry.id===assignment)
    return run && run.state!=='running' ? run : undefined
  })
}
const action = (service:Accountability, name:string, id:string) => service.manage(owner,{ action:name,id,...confirmed })

test('observations distinguish real metered criteria, Mock and owner authorization; versioned instruction changes are reversible', async()=>{
  using db = new TestMemory(':memory:')
  const {core} = makeCore(db)
  try {
    const a = createSpecialist(core)
    const old = core.accountability.view(owner).agents.find(({id})=>id===a.id)!
    assert.equal(old.office,'waiting')
    assert.equal(old.quality,undefined)
    assert.equal(old.totals.completed,0)
    await trial(core,a.id,'1',false,'12')
    assert.equal(core.accountability.view(owner).agents.find(({id})=>id===a.id)?.quality,undefined)
    const first = await trial(core,a.id,'1',true,'Результат подтверждения')
    const second = await trial(core,a.id,'1',true,'Результат подтверждения')
    assert.equal(first.result?.criterionMet,false)
    assert.equal(second.result?.criterionMet,false)
    let clock = Date.now()+10
    const service = new Accountability(db,core.factory,core.academy,()=>clock)
    const data = service.view(owner)
    const card = data.agents.find(({id})=>id===a.id)!
    assert.deepEqual(card.quality,{checked:2,passed:0})
    assert.equal(card.totals.completed,3)
    assert.equal(card.models.find(({model})=>model==='mock')?.quality,undefined)
    assert.equal(card.models.find(({model})=>model===luna)?.inputTokens,600)
    assert.equal(card.cost.spent,first.cost.spent+second.cost.spent)
    assert.equal(card.errors.criterion_failed,2)
    assert.equal(data.incidents.filter(({issue})=>issue==='criterion_failed').length,2)
    assert.ok(data.office.some((event)=>event.task===first.id && event.state==='completed'))
    const response = JSON.stringify(data)
    assert.ok(!response.includes('Подтверждённая сумма'))
    assert.ok(!response.includes('Подтверждённая сумма 12 тенге.'))
    const change = data.proposals.find(({kind})=>kind==='instructions')!
    assert.equal(change.evidence.length,2)
    assert.throws(()=>service.view(remote),{code:'forbidden'})
    assert.throws(()=>service.manage(remote,{action:'approve',id:change.id,...confirmed}),{code:'forbidden'})
    assert.throws(()=>service.manage(owner,{action:'verify',id:change.id,confirmed:false}),{code:'invalid_request'})
    assert.throws(()=>action(service,'apply',change.id),{code:'conflict'})
    assert.throws(()=>service.manage(owner,{action:'verify',id:change.id,confirmed:true,instructions:'outside contract'}),{code:'invalid_request'})
    action(service,'verify',change.id)
    action(service,'approve',change.id)
    const applied = action(service,'apply',change.id)
    const card2 = core.factory.detail(owner,a.id)
    assert.equal(card2.card.version,'2')
    assert.equal(applied.proposals.find(({id})=>id===change.id)?.state,'applied')
    assert.equal(applied.proposals.find(({id})=>id===change.id)?.comparison?.status,'insufficient')
    assert.deepEqual({...card2.versions[0].passport,instructions:a.passport.instructions},a.passport)
    await wait(25)
    await trial(core,a.id,'2',true,'Результат подтверждения')
    clock = Date.now()+10
    const comparison = service.view(owner).proposals.find(({id})=>id===change.id)?.comparison
    assert.equal(comparison?.status,'observed')
    assert.deepEqual(comparison?.before,{checked:2,passed:0})
    assert.deepEqual(comparison?.after,{checked:1,passed:1})
    const rolled = action(service,'rollback',change.id)
    assert.equal(rolled.proposals.find(({id})=>id===change.id)?.state,'rolled_back')
    const card3 = core.factory.detail(owner,a.id)
    assert.equal(card3.card.version,'3')
    assert.equal(card3.card.state,'preparation')
    assert.deepEqual(card3.versions[0].passport,a.passport)
    assert.deepEqual(rolled.decisions.map(({action})=>action),['rollback','apply','approve','verify'])
    assert.throws(()=>action(service,'rollback',change.id),{code:'conflict'})
  } finally { await core.stop() }
})

const material = { title:'Учебная выдержка',source:'Учебный каталог',edition:'1',published:'2025-01-01',
  validUntil:'2099-01-01',specialization:'TENDER AGENT',category:'synthetic',cloud:true,text:'Подтверждённые входные данные.' }
test('curriculum changes retain versioned materials and the spent budget, with non-destructive rollback', async()=>{
  using db = new TestMemory(':memory:')
  const {core} = makeCore(db)
  try {
    const a = createSpecialist(core)
    const academy = (body: Record<string,unknown>)=>core.academy.manage(owner,{...body,...confirmed})
    const library = academy({action:'material',previous:null,material}).id
    academy({action:'verify_material',id:library,version:1})
    const program = academy({action:'tender',agent:a.id,version:'1',materials:[{id:library,version:1}],
      budgetCents:4,deadline:'2099-01-01',renewalDays:30}).id
    academy({action:'approve_program',program})
    for (const exercise of [0,0]) {
      const id = academy({ action:'run',id:randomUUID(),program,phase:'practice',model:luna,locale:'ru',budgetCents:2,cloud:true,
        exercise,corpus:null,reviewOf:null,input:null }).id
      const run = await polling(()=>{ const active = db.academy.run(uid,id); return active.state==='running' ? undefined : active })
      assert.equal(run.result?.passed,false)
    }
    const suggestion = core.accountability.view(owner).proposals.find(({kind})=>kind==='curriculum')!
    assert.ok(suggestion)
    action(core.accountability,'verify',suggestion.id)
    action(core.accountability,'approve',suggestion.id)
    action(core.accountability,'apply',suggestion.id)
    const next = db.academy.activeProgram(uid,a.id,'1')!
    assert.notEqual(next.id,program)
    const original = db.academy.program(uid,program)
    assert.equal(original.state,'superseded')
    assert.equal(next.criteria.length,original.criteria.length+1)
    assert.deepEqual(next.materialRefs,original.materialRefs)
    assert.equal(next.budgetCents,original.budgetCents)
    assert.equal(next.budgetGroup,program)
    const id = randomUUID()
    const job = { id,agent:next.agent,program:next.id,model:luna,phase:'study' as const,budgetCents:4 }
    db.academy.start(uid,job)
    assert.throws(()=>db.academy.checkBudget(uid,job,40_000_000),{code:'budget_limit'})
    db.academy.finish(uid,job,'cancelled')
    action(core.accountability,'rollback',suggestion.id)
    const rolled = db.academy.activeProgram(uid,a.id,'1')!
    assert.deepEqual(rolled.criteria,original.criteria)
    assert.equal(rolled.budgetGroup,program)
  } finally { await core.stop() }
})

test('verified repeated REVIEWER problems apply a bounded workflow and the guidance reaches the actual next local review', async()=>{
  using db = new TestMemory(':memory:')
  const observed: ModelRequest[] = []
  const mock = new MockProvider()
  const provider = { async *stream(req: ModelRequest) { observed.push(req); yield* mock.stream(req) } }
  const {core} = makeCore(db,provider)
  try {
    const conversation = core.create(owner)
    const models = {master:'mock',researcher:'mock',reviewer:'mock'}
    const goal = 'Сопоставить выводы из разрешённых материалов.'
    for (const _attempt of [1,2]) {
      const id = randomUUID()
      db.agents.create(uid,{id,conversation:conversation.id,locale:'ru',goal,memory:false,cloud:false,models,budgetCents:0})
      const review = db.agents.beginAssignment(uid,id,'reviewer','review',luna)
      db.agents.closeAssignment(uid,id,review,'reviewer','review','completed',
        { accepted:[],rejected:2,concerns:'Учебная проверка.',disputed:false,insufficient:true })
      db.agents.end(uid,id,'completed')
    }
    const before = core.accountability.view(owner)
    const reviewer = before.agents.find(({id})=>id==='reviewer')!
    assert.deepEqual(reviewer.review,{checks:2,technical:0,accepted:0,rejected:4,insufficient:2})
    const proposal = before.proposals.find(({kind})=>kind==='workflow')!
    action(core.accountability,'verify',proposal.id)
    action(core.accountability,'approve',proposal.id)
    action(core.accountability,'apply',proposal.id)
    const run = randomUUID()
    core.agents.start(owner,{id:run,conversation:conversation.id,locale:'ru',goal,memory:false,cloud:false,models,budgetCents:0})
    await core.agents.waitFor(run)
    assert.ok(observed.some((req)=>req.instructions.includes('Separate confirmed findings, disagreement and missing data')))
    assert.equal(db.billing.report(uid).month.costNanos,0)
    action(core.accountability,'rollback',proposal.id)
    assert.deepEqual(db.accountability.workflow(uid),{profile:'standard',revision:2})
    core.accountability.tick(uid,Date.now()+6000,'UTC',false)
    assert.deepEqual(core.accountability.view(owner).proposals.filter(({kind})=>kind==='workflow').map(({state})=>state),['rolled_back'])
  } finally { await core.stop() }
})

test('the autonomy clock produces daily and weekly summaries and Telegram claims delivery per confirmed device', async()=>{
  using db = new TestMemory(':memory:')
  const {core} = makeCore(db)
  const now = new Date(2026,11,6,7,50)
  let clock = now.getTime()
  const service = new Accountability(db,core.factory,core.academy,()=>clock)
  const scheduler = new Autonomy(db,core.agents,undefined,()=>clock,(...args)=>service.tick(...args))
  const passphrase = 'synthetic fixture service phrase'
  const gateway = new RemoteGateway(db,passphrase,undefined,true,()=>clock)
  const conversation = core.create(owner)
  const sent: string[] = []
  const transport: TelegramTransport = {
    async poll() { return [] }, async send(_chat,text) { sent.push(text) },
    async download() { throw new Error('unneeded') }, async speak() { throw new Error('unneeded') },
  }
  const voice = new VoiceSessionManager(db,{})
  const bot = new TelegramChannel({gateway,memory:db,core,voice,wire:transport,now:()=>clock})
  try {
    const settings = { action:'schedule',daily:true,weekly:true,hour:8,weekday:now.getDay(),locale:'kk',telegram:true,...confirmed }
    assert.throws(()=>service.manage(owner,settings),{code:'forbidden'})
    const pairing = gateway.manage({ action:'pair',password:passphrase,pairing:{
      channel:'telegram',label:'Synthetic fixture',conversation:conversation.id,flags:{...remoteDefaults,notify:true},
    } }).code!
    const user = 145_200
    assert.equal(gateway.telegramCandidate(pairing,user,user),true)
    gateway.manage({action:'confirmTelegram',password:passphrase,user,chat:user})
    service.manage(owner,settings)
    scheduler.tick()
    assert.equal(db.accountability.reports(uid).length,0)
    clock = new Date(2026,11,6,8,2).getTime()
    scheduler.tick()
    scheduler.tick()
    assert.equal(db.accountability.reports(uid).length,2)
    core.agents.control(owner,{action:'stop',...confirmed})
    await bot.flush(AbortSignal.timeout(2000))
    assert.equal(sent.length,0)
    core.agents.control(owner,{action:'resume',...confirmed})
    await bot.flush(AbortSignal.timeout(2000))
    await bot.flush(AbortSignal.timeout(2000))
    assert.equal(sent.length,2)
    assert.ok(sent.some((text)=>text.includes('Күндік есеп')))
    assert.ok(sent.some((text)=>text.includes('Апталық есеп')))
    assert.ok(sent.every((text)=>!text.includes(conversation.id)))
    clock = new Date(2026,11,7,8,2).getTime()
    scheduler.tick()
    service.manage(owner,{...settings,telegram:false})
    await bot.flush(AbortSignal.timeout(2000))
    assert.equal(db.accountability.reports(uid).length,3)
    assert.equal(sent.length,2)
  } finally { await bot.stop(); await voice.stop(); scheduler.stop(); await core.stop() }
})

test('schema 17 reopens with unchanged history, accounting metadata survives restart and restore suspends delivery', async()=>{
  using folder = tempDirectory('mansur-accountability-')
  const path = join(folder.path,'profile.sqlite')
  const conversation = randomUUID()
  {
    using old = new DatabaseSync(path)
    initializeSchema(old,0,17)
    old.prepare('INSERT INTO conversations(id,owner_id,title,updated_at,model) VALUES(?,?,?,?,?)')
      .run(conversation,uid,'Синтетическая история',Date.now(),'mock')
  }
  const incident = randomUUID()
  {
    using db = new TestMemory(path)
    assert.equal(dataSchemaVersion,19)
    assert.equal(db.find(uid,conversation)?.title,'Синтетическая история')
    db.accountability.critical(uid,'master','0.6.1',incident,Date.now())
    db.accountability.configure(uid,{daily:true,weekly:true,telegram:true,hour:8,weekday:1,locale:'ru'},'UTC','synthetic-device',0)
  }
  markRestored(path,Date.now()-5000)
  {
    using db = new TestMemory(path)
    const restored = db.accountability.schedule(uid,'UTC')
    assert.equal(restored.telegram,false)
    assert.equal(restored.daily,false)
    assert.equal(restored.weekly,false)
    assert.equal(restored.device,undefined)
    assert.equal(db.accountability.incidents(uid,0)[0].task,incident)
    assert.equal(db.find(uid,conversation)?.title,'Синтетическая история')
    assert.equal(db.agents.halted(uid),true)
  }
})

test('a recorded critical incident cancels a running specialist and supervised retraining requires a separate owner decision', async()=>{
  using db = new TestMemory(':memory:')
  const dispatched = Promise.withResolvers<void>()
  const transport = { async *stream(request:ModelRequest) {
    dispatched.resolve()
    await wait(30_000,undefined,{signal:request.signal})
    yield '{}'
  } }
  const {core} = makeCore(db,transport)
  try {
    const a = createSpecialist(core)
    const run = randomUUID()
    core.factory.manage(owner,{action:'trial',id:a.id,version:'1',assignment:run,model:'mock',task:'Локальная проверка.',
      expected:'',locale:'ru',budgetCents:0,cloud:false,...confirmed})
    await dispatched.promise
    core.academy.manage(owner,{action:'incident',agent:a.id,version:'1',reason:'Синтетический инцидент проверки изоляции.',...confirmed})
    const stopped = await polling(()=>{
      const result = core.factory.detail(owner,a.id).trials.find(({id})=>id===run)
      return result?.state==='cancelled' ? result : undefined
    })
    assert.deepEqual({...stopped.cost},{spent:0,held:0})
    const dashboard = core.accountability.view(owner)
    const incident = dashboard.incidents.find(({issue,subject})=>issue==='security_violation' && subject===a.id)!
    const proposal = dashboard.proposals.find(({kind,subject})=>kind==='retrain' && subject===a.id)!
    assert.ok(incident && proposal)
    assert.equal(dashboard.agents.find(({id})=>id===a.id)?.restricted,true)
    assert.throws(()=>core.academy.manage(owner,{action:'retrain',agent:a.id,version:'1',reason:'До разбирательства.',...confirmed}),{code:'forbidden'})
    action(core.accountability,'verify',proposal.id)
    action(core.accountability,'approve',proposal.id)
    assert.throws(()=>action(core.accountability,'apply',proposal.id),{code:'forbidden'})
    action(core.accountability,'resolve',incident.id)
    assert.equal(core.factory.detail(owner,a.id).card.state,'isolated')
    action(core.accountability,'apply',proposal.id)
    assert.equal(core.factory.detail(owner,a.id).card.state,'preparation')
    assert.equal(db.academy.activeGrant(uid,a.id),undefined)
  } finally { await core.stop() }
})
