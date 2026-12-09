import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { remoteDefaults } from '../shared/remote.ts'
import { MansurCore } from '../server/core.ts'
import { extractDocument } from '../server/knowledge/extract.ts'
import { reconstruct,verifyCitation } from '../server/knowledge/structure.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { finalRule,learningFixture,learningOrigin,LessonModel } from './fixtures/learning.ts'
import { TestMemory } from './fixtures/resources.ts'

const owner={userId:'local-owner',channel:'local-web',deviceId:'loopback'} as const
const researcher='gpt-6-luna',reviewer='gpt-6.1-terra'
const plan={locale:'ru',goal:'',preset:true}
const signal=new AbortController().signal
async function open(db: TestMemory,html=learningFixture,url?:string){
  const luna=new LessonModel(),terra=new LessonModel()
  const core=new MansurCore(db,new ModelRouter(new MockProvider(),[
    {id:researcher,provider:'openai',client:luna},{id:reviewer,provider:'openai',client:terra},
  ]))
  const {document}=db.knowledge.save(owner.userId,await extractDocument({text:html,mime:'text/html',url},signal),'')
  return {core,document,luna,terra}
}
async function finish(core: MansurCore,id: string) {
  const deadline=AbortSignal.timeout(4500)
  for(;;){
    const run=core.agents.study(owner,id)
    if(run.state!=='queued' && run.state!=='working')return run
    await delay(5,undefined,{signal:deadline})
  }
}
function launch(core: MansurCore,id: string,data: Record<string,unknown>){
  const run=core.agents.documentLearning(owner,id,{...data,confirmed:true})
  assert.ok(!Array.isArray(run))
  return run
}
const settings={...plan,researcher,reviewer}
const accepted=(quote:{quote:string;maximumNanos:number})=>({...settings,cloudConsent:true,quote:quote.quote,maximumNanos:quote.maximumNanos})

test('four local modules retain every indexed item and the ending of a rule split across old passages',async()=>{
  using db=new TestMemory(':memory:')
  const {core,document,luna,terra}=await open(db,learningFixture,learningOrigin)
  try {
    const run=await finish(core,launch(core,document.id,plan).id)
    assert.equal(run.state,'completed')
    assert.deepEqual(run.modules.map((module)=>module.evidence?.find((item)=>item.listItems.length)?.listItems.length ?? 0),[4,3,3,0])
    assert.equal(luna.counts+terra.counts,0)
    assert.deepEqual(run.cost,{spent:0,held:0})
    assert.ok(run.modules.every(({structureComplete,review})=>structureComplete && review.coverage==='structural'))
    const contract=run.modules.at(-1)?.evidence?.find(({quote})=>quote.quote.includes(finalRule))
    assert.ok(contract?.quote.segments && new Set(contract.quote.segments.map(({passage})=>passage)).size>=2)
    assert.ok(verifyCitation(contract.quote,(number)=>db.knowledge.byNumber(owner.userId,document.id,number)))
    assert.ok(!run.modules[2].evidence?.some(({quote})=>quote.quote.includes('условного закона')))
  } finally {await core.stop()}
})

test('a header, a gap in list item numbers, and a cut sentence cannot pass the local coverage gate',async()=>{
  using db=new TestMemory(':memory:')
  const html='<title>Макет</title><main><h2>Статья 10. Способы закупок</h2><p>1. Способы закупок перечислены:</p>'+
    '<p>1) учёт учебного конкурса;</p><p>3) рассмотрение учебного каталога.</p><p>2. Способ выбирают при наличии</p></main>'
  const {core,document}=await open(db,html,learningOrigin)
  try {
    const goal={...plan,preset:false,goal:'Статья 10. Какие способы закупок перечислены?'}
    const done=await finish(core,launch(core,document.id,goal).id)
    const module=done.modules[0]
    assert.equal(module.review.coverage,'partial')
    assert.equal(module.structureComplete,false)
    assert.equal(module.theory.length,0)
    assert.ok(module.evidence?.every(({complete})=>!complete))
    const part={number:1,text:'1. Условия перечислены: 1) учебная проверка; 2) сверка карточки.',links:[]}
    const prep=reconstruct(document,[part],()=>part)
    assert.deepEqual(prep.evidence[0].listItems,['1)','2)'])
  } finally {await core.stop()}
})

test('professional learning requires an explicit one-use quote, performs independent reviews and preserves Academy content',async()=>{
  using db=new TestMemory(':memory:')
  const {core,document,luna,terra}=await open(db,learningFixture,learningOrigin)
  try {
    const unaffordable=core.agents.learningQuote(owner,document.id,settings)
    assert.ok(unaffordable.maximumNanos>unaffordable.availableNanos)
    assert.equal(luna.counts+terra.counts,0)
    assert.throws(()=>launch(core,document.id,accepted(unaffordable)),{code:'budget_limit'})
    db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
    const quote=core.agents.learningQuote(owner,document.id,settings)
    assert.throws(()=>launch(core,document.id,{...accepted(quote),cloudConsent:false}),{code:'invalid_request'})
    assert.throws(()=>launch(core,document.id,{...accepted(quote),maximumNanos:quote.maximumNanos-1}),{code:'conflict'})
    assert.equal(luna.counts+terra.counts,0)
    const run=launch(core,document.id,accepted(quote))
    assert.equal(launch(core,document.id,accepted(quote)).id,run.id)
    const done=await finish(core,run.id)
    assert.equal(done.state,'completed',JSON.stringify(done.failure))
    assert.equal(luna.calls.length,5)
    assert.equal(terra.calls.length,4)
    assert.ok(done.cost.spent>0 && done.cost.spent<quote.maximumNanos && done.cost.held===0)
    assert.equal(db.billing.report(owner.userId).month.costNanos,done.cost.spent)
    assert.deepEqual(done.modules.map(({professional,review})=>[professional?.reviewer,review.coverage,review.edition]),
      Array.from({length:4},()=>[reviewer,'substantive','unconfirmed']))
    assert.equal(launch(core,document.id,accepted(quote)).id,run.id)
    assert.equal(luna.calls.length,5)

    const {id:agent}=core.factory.propose(owner,{specialization:'TENDER AGENT',locale:'ru'})
    const proposal=core.factory.view(owner).proposals.find(({id})=>id===agent)!
    core.factory.manage(owner,{action:'approve',confirmed:true,id:agent,revision:proposal.revision,passport:proposal.passport})
    const manage=(data:Record<string,unknown>)=>core.academy.manage(owner,{...data,confirmed:true})
    const old=manage({action:'tender',agent,version:'1',materials:[],budgetCents:25,deadline:'2090-01-01',renewalDays:30})
    const transfer={action:'learning_modules',study:run.id,program:old.id,modules:[0,1,2,3],
      edition:'Учебная редакция',published:'2024-07-01',validUntil:'2090-01-01'}
    assert.throws(()=>manage({...transfer,cloud:true}),{academyReason:'material_cloud'})
    core.agents.study(owner,run.id,{action:'attest',confirmed:true,revision:'2026-05-12',effective:'2026-05-15',url:learningOrigin})
    const newProgram=manage({...transfer,cloud:true})
    const refs=db.academy.program(owner.userId,newProgram.id).materialRefs
    const materials=refs.map(({id,version})=>core.academy.learningMaterial(owner,id,version))
    assert.deepEqual(materials.map(({lesson})=>lesson),done.modules)
    assert.ok(materials.every(({status,cloud})=>status==='proposed' && cloud))
    assert.ok(core.academy.view(owner).library.every((entry)=>entry.hasLesson && !entry.lesson))
    assert.throws(()=>core.academy.learningMaterial({...owner,channel:'telegram',signal,flags:remoteDefaults},refs[0].id,1),{code:'forbidden'})
    assert.equal(core.academy.view(owner).grants.length,0)
  } finally {await core.stop()}
})

test('the application vetoes a missing list item despite model approval and keeps the two review roles separate',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const {core,document,luna,terra}=await open(db,learningFixture,learningOrigin)
  luna.omit=true
  try {
    const quote=core.agents.learningQuote(owner,document.id,settings)
    const done=await finish(core,launch(core,document.id,accepted(quote)).id)
    assert.equal(done.state,'completed')
    assert.deepEqual(done.modules.map(({review})=>review.coverage),['partial','partial','partial','substantive'])
    assert.ok(done.modules[0].professional?.review.some(({supported,entireList})=>supported && !entireList))
    assert.equal(terra.calls.length,4)
  } finally {await core.stop()}
})

test('failed, incomplete and unknown model operations are settled or held without paid replay',async()=>{
  for(const option of ['malformed','incomplete','unknown','oversized'] as const){
    using db=new TestMemory(':memory:')
    db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
    const {core,document,luna,terra}=await open(db,learningFixture,learningOrigin)
    luna[option]=true
    try {
      const quote=core.agents.learningQuote(owner,document.id,settings)
      const done=await finish(core,launch(core,document.id,accepted(quote)).id)
      assert.equal(done.state,'failed')
      assert.equal(done.failure,{malformed:'provider_json_invalid',incomplete:'provider_incomplete',unknown:'server_error',oversized:'body_limit'}[option])
      assert.equal(luna.counts,1)
      assert.equal(terra.counts,0)
      assert.equal(Boolean(done.cost.held),option==='unknown')
      assert.equal(Boolean(done.cost.spent),option==='malformed' || option==='incomplete')
      const prior=launch(core,document.id,accepted(quote))
      assert.equal(prior.id,done.id)
      assert.equal(luna.counts,1)
      assert.throws(()=>core.agents.study(owner,done.id,{confirmed:true,action:'resume'}),{code:'conflict'})
    } finally {await core.stop()}
  }
})

test('cloud planning is unavailable for a private import and a running analysis honours Stop',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const local=await open(db)
  try {
    assert.throws(()=>local.core.agents.learningQuote(owner,local.document.id,settings),{code:'forbidden'})
    assert.equal(local.luna.counts+local.terra.counts,0)
  } finally {await local.core.stop()}
  const indexed=await extractDocument({text:learningFixture,mime:'text/html',url:learningOrigin},signal)
  for(const item of indexed.passages)item.text=item.text.replace('наличие учебного сертификата','запись bearer '+'X'.repeat(25))
  const indexFromPriorVersion=db.knowledge.save(owner.userId,indexed,'').document
  const publicIndex=await open(db,learningFixture,learningOrigin)
  try {
    const quote=publicIndex.core.agents.learningQuote(owner,indexFromPriorVersion.id,settings)
    assert.throws(()=>launch(publicIndex.core,indexFromPriorVersion.id,accepted(quote)),{code:'memory_secret'})
    assert.equal(publicIndex.luna.counts+publicIndex.terra.counts,0)
  } finally {await publicIndex.core.stop()}
  const {core,document,luna,terra}=await open(db,learningFixture,learningOrigin)
  luna.hold=true
  try {
    const quote=core.agents.learningQuote(owner,document.id,settings)
    const run=launch(core,document.id,accepted(quote))
    const deadline=AbortSignal.timeout(4500)
    while(!luna.calls.length)await delay(5,undefined,{signal:deadline})
    core.agents.study(owner,run.id,{confirmed:true,action:'pause'})
    await core.stop()
    const paused=core.agents.study(owner,run.id)
    assert.equal(paused.state,'paused')
    assert.ok(paused.cost.held>0)
    assert.equal(paused.cost.spent,0)
    assert.equal(terra.calls.length,0)
  } finally {await core.stop()}
})

test('the reviewer can trigger one bounded re-read of neighbouring indexed units',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const html='<title>Макет измерительного прибора</title><main><h2>Глава 1. Точность</h2>'+
    Array.from({length:7},(_,i)=>'<p>'+(i+1)+'. Калибровка датчика выполняется на учебной шкале '+(i+1)+'.</p>').join('')+'</main>'
  const {core,document,luna,terra}=await open(db,html,learningOrigin)
  terra.gap=true
  const custom={...settings,preset:false,goal:'Глава 1. Точность калибровки датчика'}
  try {
    const quote=core.agents.learningQuote(owner,document.id,custom)
    const done=await finish(core,launch(core,document.id,{...accepted(quote),...custom}).id)
    assert.equal(done.state,'completed')
    assert.equal(luna.calls.length+terra.calls.length,quote.calls)
    const supplement=luna.calls.filter(({input})=>input.supplement?.length)
    assert.equal(supplement.length,1)
    assert.equal(supplement[0].input.supplement?.[0].id,6)
    assert.equal(done.modules[0].review.coverage,'partial')
    assert.equal(done.modules[0].professional?.explanations.length,7)
  } finally {await core.stop()}
})
