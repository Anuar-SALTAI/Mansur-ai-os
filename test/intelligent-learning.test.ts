import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { remoteDefaults } from '../shared/remote.ts'
import type { LearningEstimate,LearningRun } from '../shared/learning.ts'
import { MansurCore } from '../server/core.ts'
import { extractDocument } from '../server/knowledge/extract.ts'
import { reconstruct,verifyCitation } from '../server/knowledge/structure.ts'
import { OpenAIProvider } from '../server/providers/openai.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { finalRule,learningFixture,learningOrigin,learningResponse,LessonModel } from './fixtures/learning.ts'
import { tempDirectory,TestMemory } from './fixtures/resources.ts'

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
    assert.equal(terra.calls.length,8)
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
    assert.equal(terra.calls.length,8)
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
      assert.equal(done.failure,{malformed:'provider_json_invalid',incomplete:'output_token_limit',unknown:'server_error',oversized:'body_limit'}[option])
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

test('Kazakh article 10 counts five complete entries even when two questions share the topic word',async()=>{
  using db=new TestMemory(':memory:')
  const methods='<p>1. Сатып алу мынадай тәсілдермен жүзеге асырылады:</p>'+
    '<p>1) оқу конкурсы;</p><p>2) оқу аукционы;</p><p>3) оқу каталогы;</p>'+
    '<p>4) оқу бағаларын сұрату;</p><p>5) оқу тексерісі.</p>'+
    '<p>2. Тапсырыс беруші тәсілді таңдайды және карточкадағы шарт бойынша қолданады.</p>'
  const base='<title>Синтетикалық жаттығу</title><main><h2>10-бап. Мемлекеттік сатып алу тәсілдері</h2>'
  const {core,document}=await open(db,base+methods+'</main>',learningOrigin)
  try{
    const done=await finish(core,launch(core,document.id,{...plan,locale:'kk'}).id)
    const module=done.modules[0]
    assert.equal(module.evidence?.find(({listItems})=>listItems.length)?.listItems.length,5)
    assert.equal(module.review.aspects[0].status,'supported')
    assert.ok(module.review.aspects[0].passages.length)
    const broken=await extractDocument({text:base+methods.replace('<p>3) оқу каталогы;</p>','')+'</main>',mime:'text/html',url:learningOrigin},signal)
    const other=db.knowledge.save(owner.userId,broken,'').document
    const partial=await finish(core,launch(core,other.id,{...plan,locale:'kk'}).id)
    assert.equal(partial.modules[0].review.aspects[0].status,'missing')
    assert.equal(partial.modules[0].review.coverage,'partial')
  }finally{await core.stop()}
})

test('nested list numbering closes inner sequences and recognizes inserted amendments without hiding gaps',async()=>{
  using db=new TestMemory(':memory:')
  const html='<title>Учебный макет</title><main><h2>Статья 7. Ограничения участия</h2>'+
    '<p>1. Участник не вправе участвовать в следующих случаях:</p>'+
    '<p>1) проверяемый участник подпадает под такие условия:</p>'+
    '<p>1) совпадает маркировка;</p><p>2) совпадает номер карты.</p>'+
    '<p>2) участник заполнил журнал;</p><p>2‑1) участник относится к вставному пункту;</p>'+
    '<p>3) действует запрет на участие.</p>'+
    '<p>2. Ограничение не распространяется на исключения по учебной карточке.</p>'+
    '<h2>Статья 11. Квалификационные требования</h2>'+
    '<p>1. Установлены следующие квалификационные требования:</p>'+
    '<p>1) предоставить подтверждение, если действуют следующие условия:</p>'+
    '<p>а) карточка действительна;</p><p>б) номер подтверждения совпадает.</p>'+
    '<p>2) представить учебную справку.</p><p>2. Соответствие подтверждается проверкой документа.</p></main>'
  const {core,document}=await open(db,html,learningOrigin)
  try {
    const done=await finish(core,launch(core,document.id,plan).id)
    const [,article7,article11]=done.modules
    assert.deepEqual(article7.evidence?.[0].listItems,['1)','1)','2)','2)','2‑1)','3)'])
    assert.deepEqual(article11.evidence?.[0].listItems,['1)','а)','б)','2)'])
    assert.ok(article7.structureComplete && article11.structureComplete)
    const broken=html.replace('2) совпадает номер карты.','3) совпадает номер карты.')
      .replace('б) номер подтверждения совпадает.','в) номер подтверждения совпадает.')
    const partial=await extractDocument({text:broken,mime:'text/html',url:learningOrigin},signal)
    const other=db.knowledge.save(owner.userId,partial,'').document
    const rejected=await finish(core,launch(core,other.id,plan).id)
    assert.equal(rejected.modules[1].structureComplete,false)
    assert.equal(rejected.modules[1].review.coverage,'partial')
    assert.equal(rejected.modules[2].structureComplete,false)
  }finally{await core.stop()}
})

test('invalid structured responses expose only safe field diagnostics and settle each charged stage once',async()=>{
  const cases=[
    {phase:'plan',issue:'required',path:'$.objectives.o4',change:()=>JSON.stringify({objectives:{o1:[],o2:[],o3:[],o99:[]}})},
    {phase:'plan',issue:'count',path:'$.objectives.o1',change:()=>JSON.stringify({objectives:{
      o1:['Қандай талап тексеріледі?','Қай жерден қараймыз?','Қандай ерекшелік бар?'],o2:[],o3:[],o4:[],
    }})},
    {phase:'research',issue:'identifier',path:'$.exercise.evidence[0]',change:(json:string)=>json.replace(/"evidence":\[\d+\]/u,'"evidence":[107]')},
    {phase:'research',issue:'length',path:'$.explanations.u1.interpretation',change:(json:string)=>json.replace(
      /"interpretation":"[^"]+"/u,'"interpretation":"'+('Ә'.repeat(421))+'"')},
    {phase:'research',issue:'count',path:'$.explanations.u1.items',change:(json:string)=>json.replace(/"items":\[[^\]]+\]/u,'"items":[]')},
    {phase:'review',issue:'type',path:'$.questions.q1',change:(json:string)=>json.replace('"q1":true','"q1":"true"')},
    {phase:'review',issue:'duplicate',path:'$.questions.q1',change:(json:string)=>json.replace('"q1":true','"q1":false,"q\\u0031":true')},
    {phase:'review',issue:'extra',path:'$.findings',change:(json:string)=>json.replace('"findings":{','"findings":{"Личная пометка оператора":"Пробный текст",')},
    {phase:'review',issue:'count',path:'$.findings.u1.items',change:(json:string)=>json.replace(/"items":\[/u,'"items":[false,')},
  ] as const
  for(const scenario of cases){
    using db=new TestMemory(':memory:')
    db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
    const {core,document,luna,terra}=await open(db,learningFixture,learningOrigin)
    const selected=scenario.phase==='review' ? terra : luna
    selected.rewrite=(name,json)=>name===('mansur_learning_'+scenario.phase+'_v2') ? scenario.change(json) : json
    try{
      const quote=core.agents.learningQuote(owner,document.id,settings)
      const done=await finish(core,launch(core,document.id,accepted(quote)).id)
      assert.equal(done.failure,'provider_schema_invalid',JSON.stringify(done.diagnostic))
      assert.equal(done.diagnostic?.phase,scenario.phase)
      assert.equal(done.diagnostic?.model,scenario.phase==='review' ? reviewer : researcher)
      assert.equal(done.diagnostic?.schema,'mansur_learning_'+scenario.phase+'_v2')
      assert.equal(done.diagnostic?.issue?.reason,scenario.issue)
      assert.equal(done.diagnostic?.issue?.path,scenario.path)
      assert.match(done.diagnostic?.requestId ?? '',/^req_fixture_/u)
      assert.equal(done.diagnostic?.usage?.output,55)
      assert.ok((done.diagnostic?.costNanos ?? 0)>0)
      assert.equal(done.cost.held,0)
      assert.equal(done.cost.spent,db.billing.report(owner.userId).month.costNanos)
      assert.equal(done.modules.length,0)
      assert.ok(!JSON.stringify(done.diagnostic).includes('Личная пометка оператора'))
      assert.equal(launch(core,document.id,accepted(quote)).id,done.id)
      assert.equal(luna.calls.length+terra.calls.length,{plan:1,research:2,review:3}[scenario.phase])
    }finally{await core.stop()}
  }
})

test('an approved plan, completed modules and reviewed batches survive a later SQLite checkpoint failure and restart',async()=>{
  using dir=tempDirectory('mansur-learning-stability-')
  const path=join(dir.path,'learning.sqlite')
  const html='<title>Учебное пособие</title><main><h2>Глава 1. Проверка</h2>'+
    '<p>1. Проверка датчика выполняется на учебной шкале.</p><h2>Глава 2. Калибровка</h2>'+
    Array.from({length:7},(_,i)=>'<p>'+(i+1)+'. Калибровка датчика выполняется на проверочной шкале '+(i+1)+'.</p>').join('')+'</main>'
  let id='',evidenceRequestCount=0
  {
    using db=new TestMemory(path)
    db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
    const {core,document,luna}=await open(db,html,learningOrigin)
    luna.rewrite=(name,json)=>{
      if(name==='mansur_learning_research_v2' && ++evidenceRequestCount===3)return '{"explanations":{}}'
      return json
    }
    try{
      const custom={...settings,preset:false,goal:'Глава 1. Проверка датчика\nГлава 2. Калибровка датчика'}
      const quote=core.agents.learningQuote(owner,document.id,custom)
      const done=await finish(core,launch(core,document.id,{...accepted(quote),...custom}).id)
      id=done.id
      assert.equal(done.failure,'provider_schema_invalid')
      assert.equal(done.diagnostic?.module,2)
      assert.equal(done.diagnostic?.batch,2)
      assert.equal(done.modules.length,1)
      assert.equal(done.progress?.questions?.length,2)
      assert.equal(done.progress?.batches.length,1)
      assert.equal(done.progress?.batches[0].module,2)
      assert.equal(done.progress?.batches[0].explanations.length,5)
      assert.equal(done.cost.held,0)
    }finally{await core.stop()}
  }
  {
    using db=new TestMemory(path)
    db.recoverInterrupted()
    const {core,luna,terra}=await open(db)
    try{
      const prior=core.agents.study(owner,id)
      assert.equal(prior.state,'failed')
      assert.equal(prior.modules.length,1)
      assert.equal(prior.progress?.batches[0].explanations.length,5)
      assert.equal(prior.diagnostic?.requestId,'req_fixture_4')
      assert.equal(prior.cost.spent,db.billing.report(owner.userId).month.costNanos)
      assert.throws(()=>core.agents.study(owner,id,{confirmed:true,action:'resume'}),{code:'conflict'})
      assert.equal(luna.calls.length+terra.calls.length,0)
      const checks=core.agents.learningDiagnostics(owner,id)
      assert.equal(checks[1].reviewed,5)
      assert.ok(checks[1].canReview)
      const quote=core.agents.learningSynthesis(owner,id,{module:2},true) as LearningEstimate
      assert.equal(quote.calls,5)
      assert.equal(luna.calls.length+terra.calls.length,0)
      const resumed=startSaved(core,id,2,quote)
      const synthesis=await finish(core,resumed.id)
      assert.equal(synthesis.state,'completed',JSON.stringify(synthesis.diagnostic))
      assert.equal(synthesis.modules[0].professional?.explanations.length,7)
      assert.deepEqual(luna.calls.map(({name,input})=>[name,input.source.map(({id})=>id)]),[['mansur_learning_research_v2',[6,7]]])
      assert.deepEqual(terra.calls.map(({name})=>name),['mansur_learning_review_v2','mansur_learning_synthesis_v2'])
      assert.equal(synthesis.cost.held,0)
      assert.equal(core.agents.study(owner,id).cost.spent,prior.cost.spent)
    }finally{await core.stop()}
  }
})

test('Responses API transport handles bounded format repair, schema rejection and incomplete output without retry',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const calls:string[]=[]
  const schemas=new Map<string,unknown>()
  let rejectSchema=true
  const fetchFixture:typeof fetch=async (url,options)=>{
    const req=JSON.parse(String(options?.body))
    const {name,schema,strict}=req.text.format
    const endpoint=new URL(String(url)).pathname
    assert.equal(strict,true)
    calls.push(req.model+' '+endpoint+' '+name)
    const headers={'x-request-id':'req_responses_'+calls.length}
    if(endpoint.endsWith('/input_tokens')){
      schemas.set(name,schema)
      return Response.json({input_tokens:200},{headers})
    }
    assert.deepEqual(schema,schemas.get(name))
    assert.equal(req.stream,false)
    assert.equal(req.store,false)
    const message=JSON.parse(req.input[0].content)
    if(name==='mansur_learning_review_v2' && rejectSchema)return Response.json({error:{code:'invalid_json_schema',param:'text.format.schema',
      message:'PRIVATE diagnostic content from provider'}},{status:400,headers})
    const incomplete=name==='mansur_learning_review_v2'
    const text=name==='mansur_learning_plan_v2' ? '\uFEFF```json\n{"objectives":{"o1":["Қандай тәсіл берілген?",],"o2":[],"o3":[],"o4":[],},}\n```' :
      JSON.stringify(learningResponse(name,message))
    return Response.json({status:incomplete ? 'incomplete' : 'completed',incomplete_details:incomplete ? {reason:'max_output_tokens'} : null,
      model:req.model,service_tier:'default',output:[{type:'message',content:[{type:'output_text',text}]}],
      usage:{input_tokens:200,output_tokens:71,total_tokens:271,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:3}}},{headers})
  }
  const core=new MansurCore(db,new ModelRouter(new MockProvider(),[
    {id:researcher,provider:'openai',client:new OpenAIProvider('synthetic-test-value',researcher,fetchFixture)},
    {id:reviewer,provider:'openai',client:new OpenAIProvider('synthetic-test-value',reviewer,fetchFixture)},
  ]))
  const {document}=db.knowledge.save(owner.userId,await extractDocument({text:learningFixture,mime:'text/html',url:learningOrigin},signal),'')
  try{
    const quote=core.agents.learningQuote(owner,document.id,settings)
    assert.equal(calls.length,0)
    const done=await finish(core,launch(core,document.id,accepted(quote)).id)
    assert.equal(done.failure,'provider_schema_rejected',JSON.stringify(done.diagnostic))
    assert.equal(done.diagnostic?.requestId,'req_responses_6')
    assert.equal(done.diagnostic?.issue?.path,'$.text.format.schema')
    assert.equal(done.diagnostic?.costNanos,0)
    assert.equal(done.cost.held,0)
    assert.ok(done.cost.spent>0)
    assert.equal(done.progress?.questions?.[0].at(-1),'Қандай тәсіл берілген?')
    assert.equal(calls.length,6)
    assert.ok(!JSON.stringify(done.diagnostic).includes('PRIVATE diagnostic'))
    rejectSchema=false
    const newQuote=core.agents.learningQuote(owner,document.id,settings)
    const second=await finish(core,launch(core,document.id,accepted(newQuote)).id)
    assert.equal(second.failure,'output_token_limit')
    assert.equal(second.diagnostic?.requestId,'req_responses_12')
    assert.equal(second.diagnostic?.completion?.reason,'max_output_tokens')
    assert.equal(second.diagnostic?.usage?.reasoning,3)
    assert.ok((second.diagnostic?.costNanos ?? 0)>0)
    assert.equal(second.cost.held,0)
    assert.equal(calls.length,12)
  }finally{await core.stop()}
})

function startSaved(core:MansurCore,id:string,module:number,quote:LearningEstimate) {
  return core.agents.learningSynthesis(owner,id,{module,confirmed:true,cloudConsent:true,
    quote:quote.quote,maximumNanos:quote.maximumNanos},false) as LearningRun
}

const kazakhGoal='10-бап. Сатып алу тәсілдері және өтінімді қамтамасыз етудің шарттары қалай байланысты?'
const article10='<title>Оқу құжаты. Жасанды 10-бап</title><main><h2>10-бап. Сатып алу тәсілдері</h2>'+
  '<p>1. Оқу макетінде бірнеше сатып алу тәсілі бар. Нақты тәсілді таңдауға шарттар әсер етеді.</p>'+
  '<p>2. Бағалау нәтижелері тексеру парағына жазылады.</p>'+
  '<p>3. Тапсырыс беруші ішкі негіздемені тіркейді.</p>'+
  '<p>4. Кестені тексеруші қарау мерзімін белгілейді және '+
  Array.from({length:20},(_,i)=>'оқу кестесінің '+(i+1)+' жолын құжаттағы оқу өлшемдерімен салыстырып').join(', ')+
  ', тексеру нәтижесін бөлек тіркейді.</p>'+
  '<p>5. Тіркеуші материалды оқу мұрағатына сақтайды.</p>'+
  '<p>6. Егер сатып алу 1-тармақтың 1) тармақшасына сәйкес конкурс арқылы өтсе, өтінімді қамтамасыз ету талап етіледі.</p>'+
  '<p>7. Тұрғын үйге қатысты жағдайда конкурс міндетті екені осы оқу құжатында белгіленбеген.</p></main>'

test('final REVIEWER supports a standalone question using two batches that could not answer it separately',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const {core,document,luna,terra}=await open(db,article10,learningOrigin)
  luna.rewrite=(name,json)=>name==='mansur_learning_plan_v2' ?
    JSON.stringify({objectives:{o1:['және қамтамасыз ету?','Өтінімді қамтамасыз ету қай кезде қажет?']}}) : json
  terra.rewrite=(name,json)=>{
    if(name==='mansur_learning_review_v2')return json.replace(/"q\d+":true/gu,(item)=>item.replace('true','false'))
    if(name!=='mansur_learning_synthesis_v2')return json
    const draft=JSON.parse(json)
    const refs=[{id:1,quote:'Оқу макетінде бірнеше сатып алу тәсілі бар.'},
      {id:6,quote:'өтінімді қамтамасыз ету талап етіледі.'}]
    draft.questions.q1={status:2,answer:'Оқу макетінде бірнеше тәсіл бар. Қамтамасыз ету 1) тармақшадағы конкурс таңдалғанда талап етіледі.',
      reason:'',refs}
    draft.connections=[{kind:0,text:'Өтінімді қамтамасыз ету нақты тәсіл таңдалғанда іске қосылатын шарт.',refs}]
    return JSON.stringify(draft)
  }
  try{
    const settings={locale:'kk',goal:kazakhGoal,preset:false,researcher,reviewer}
    const quote=core.agents.learningQuote(owner,document.id,settings)
    assert.equal(quote.calls,8)
    const run=await finish(core,launch(core,document.id,{...accepted(quote),...settings}).id)
    assert.equal(run.state,'completed',JSON.stringify(run.diagnostic))
    assert.deepEqual(run.plan.objectives[0].aspects,[kazakhGoal])
    const module=run.modules[0]
    const final=module.professional!.synthesis!
    assert.deepEqual(module.controls,[kazakhGoal,'Өтінімді қамтамасыз ету қай кезде қажет?'])
    assert.deepEqual(final.questions[0].refs.map(({id})=>id),[1,6])
    assert.equal(new Set(final.questions[0].refs.flatMap(({passages})=>passages)).size,2)
    assert.ok(module.professional?.batches?.[0].units.includes(1) && module.professional.batches[1].units.includes(6))
    assert.ok(module.professional?.batches?.every(({questions})=>questions?.every(({answered})=>!answered)))
    assert.equal(final.questions[0].status,'supported')
    assert.equal(final.connections[0].kind,'condition')
    assert.equal(module.review.coverage,'substantive')
    assert.equal(run.cost.held,0)
  }finally{await core.stop()}
})

test('stored article 10 synthesis detects the unsupported mandatory housing example without another research charge',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const {core,document,luna,terra}=await open(db,article10,learningOrigin)
  try{
    const settings={locale:'kk' as const,goal:kazakhGoal,preset:false,researcher,reviewer}
    const quote=core.agents.learningQuote(owner,document.id,settings)
    const current=await finish(core,launch(core,document.id,{...accepted(quote),...settings}).id)
    assert.equal(current.state,'completed')
    const snapshot=current.modules[0]
    const {synthesis:_final,batches:_batches,...oldAnalysis}=snapshot.professional!
    const fragments=['10-бап. Сатып алу тәсілдері','өтінімді қамтамасыз етудің шарттары']
    const oldPlan={locale:'kk' as const,objectives:[{...current.plan.objectives[0],aspects:fragments}]}
    const old=db.knowledge.learning.start(owner.userId,document.id,document.fingerprint,oldPlan,current.approved)
    db.knowledge.learning.claim(owner.userId,old.id)
    const exercise={scenario:'Тапсырыс беруші тұрғын үйді сатып алуды қарастырады.',question:'Конкурс міндетті ме?',
      answer:'Конкурс міндетті, сондықтан конкурсқа қатысуға өтінімді қамтамасыз ету қажет.',evidence:[1]}
    db.knowledge.learning.checkpoint(owner.userId,old,{...snapshot,controls:fragments,
      professional:{...oldAnalysis,exercises:[exercise,...oldAnalysis.exercises.slice(1)]},
      review:{...snapshot.review,coverage:'partial',aspects:fragments.map((question)=>({question,status:'missing',passages:[]}))}})
    const count=luna.calls.length+terra.calls.length
    const diagnosis=core.agents.learningDiagnostics(owner,old.id)[0]
    assert.ok(diagnosis.canReview && diagnosis.questions.some(({fragment})=>fragment))
    assert.equal(diagnosis.verified,diagnosis.indexed)
    assert.equal(luna.calls.length+terra.calls.length,count)
    assert.throws(()=>core.agents.learningDiagnostics({...owner,userId:'different-owner'},old.id),{code:'forbidden'})
    const estimate=core.agents.learningSynthesis(owner,old.id,{module:1},true) as LearningEstimate
    assert.equal(estimate.calls,1)
    assert.ok(estimate.maximumNanos<quote.maximumNanos)
    assert.equal(luna.calls.length+terra.calls.length,count)
    assert.throws(()=>core.agents.learningSynthesis(owner,old.id,{module:1,confirmed:true,cloudConsent:false,
      maximumNanos:estimate.maximumNanos,quote:estimate.quote},false),{code:'invalid_request'})
    terra.rewrite=(name,json)=>{
      if(name!=='mansur_learning_synthesis_v2')return json
      const draft=JSON.parse(json)
      draft.exercises.e1={status:3,reason:'1) тармақша бойынша конкурс таңдалғанын жағдай растамайды. Қамтамасыз ету туралы норма конкурсты таңдауды міндеттемейді.',
        refs:[{id:6,quote:'Егер сатып алу 1-тармақтың 1) тармақшасына сәйкес конкурс арқылы өтсе'},
          {id:7,quote:'Тұрғын үйге қатысты жағдайда конкурс міндетті екені осы оқу құжатында белгіленбеген.'}]}
      return JSON.stringify(draft)
    }
    const derived=startSaved(core,old.id,1,estimate)
    const reused=await finish(core,derived.id)
    assert.equal(reused.state,'completed',JSON.stringify(reused.diagnostic))
    assert.equal(reused.approved?.calls,1)
    assert.deepEqual(reused.reuse,{run:old.id,module:1})
    const final=reused.modules[0].professional?.synthesis
    assert.equal(final?.questions[0].question,kazakhGoal)
    assert.equal(final?.exercises[0].status,'conflict')
    assert.deepEqual(final?.exercises[0].refs.map(({id})=>id),[6,7])
    assert.equal(reused.modules[0].review.coverage,'partial')
    assert.equal(luna.calls.length+terra.calls.length,count+1)
    assert.equal(startSaved(core,old.id,1,estimate).id,derived.id)
    assert.equal(luna.calls.length+terra.calls.length,count+1)
    assert.equal(core.agents.study(owner,old.id).modules[0].professional?.synthesis,undefined)
    assert.ok(reused.cost.spent>0 && reused.cost.held===0)
  }finally{await core.stop()}
})

test('final synthesis rejects invented quotations, preserves reviewed batches and retries only the final check after new consent',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const {core,document,luna,terra}=await open(db,article10,learningOrigin)
  try{
    terra.rewrite=(name,json)=>{
      if(name!=='mansur_learning_synthesis_v2')return json
      const draft=JSON.parse(json)
      draft.questions.q1.refs[0].quote='Несуществующая выдуманная цитата.'
      return JSON.stringify(draft)
    }
    const settings={locale:'kk',goal:kazakhGoal,preset:false,researcher,reviewer}
    const quote=core.agents.learningQuote(owner,document.id,settings)
    const failed=await finish(core,launch(core,document.id,{...accepted(quote),...settings}).id)
    assert.equal(failed.failure,'provider_schema_invalid')
    assert.equal(failed.diagnostic?.phase,'synthesis')
    assert.equal(failed.diagnostic?.issue?.path,'$.questions.q1.refs[0]')
    assert.equal(failed.progress?.batches.length,2)
    assert.equal(failed.cost.held,0)
    assert.ok(!JSON.stringify(failed.diagnostic).includes('выдуманная цитата'))
    const calls=luna.calls.length+terra.calls.length
    terra.rewrite=undefined
    const estimate=core.agents.learningSynthesis(owner,failed.id,{module:1},true) as LearningEstimate
    assert.equal(estimate.calls,1)
    const outcome=await finish(core,startSaved(core,failed.id,1,estimate).id)
    assert.equal(outcome.state,'completed',JSON.stringify(outcome.diagnostic))
    assert.equal(luna.calls.length+terra.calls.length,calls+1)
    assert.equal(outcome.modules[0].review.coverage,'substantive')
  }finally{await core.stop()}
})

test('GLOBAL REVIEWER accepts seven grounded references with repeated unit IDs and filters invalid connections independently',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const {core,document,luna,terra}=await open(db,article10,learningOrigin)
  luna.rewrite=(name,json)=>name==='mansur_learning_research_v2' ?
    json.replace(/"evidence":\[(\d+)\]/u,'"evidence":[$1,$1]') : json
  terra.rewrite=(name,json)=>{
    if(name!=='mansur_learning_synthesis_v2')return json
    const draft=JSON.parse(json)
    const first={id:1,quote:'Оқу макетінде бірнеше сатып алу тәсілі бар.'}
    const second={id:1,quote:'Нақты тәсілді таңдауға шарттар әсер етеді.'}
    const rule={id:6,part:1}
    draft.questions.q1.refs=[first,rule,first,rule,{id:7,part:1},first,second]
    draft.connections=[{kind:0,text:'Оқу құжатында бір ғана бөлік пайдаланылған.',refs:[first,second]},
      {kind:0,text:'Екі дерек шартты нақтылайды.',refs:[second,rule]}]
    return JSON.stringify(draft)
  }
  try{
    const settings={locale:'kk',goal:kazakhGoal,preset:false,researcher,reviewer}
    const quote=core.agents.learningQuote(owner,document.id,settings)
    const done=await finish(core,launch(core,document.id,{...accepted(quote),...settings}).id)
    assert.equal(done.state,'completed',JSON.stringify(done.diagnostic))
    const synthesis=done.modules[0].professional!.synthesis!
    assert.equal(synthesis.questions[0].refs.length,4)
    assert.equal(synthesis.questions[0].refs.filter(({id})=>id===1).length,2)
    assert.equal(synthesis.connections.length,1)
    assert.equal(synthesis.unlinkedConnections,true)
    assert.equal(done.modules[0].review.coverage,'partial')
    assert.ok(done.modules[0].professional!.exercises.every(({evidence})=>evidence.length===1))
    assert.equal(terra.calls.filter(({name})=>name==='mansur_learning_synthesis_v2').length,1)
    assert.equal(done.cost.held,0)
  }finally{await core.stop()}
})

test('a settled researcher draft survives a reviewer failure and restart without another research dispatch',async()=>{
  using temp=tempDirectory('mansur-learning-draft-')
  const path=join(temp.path,'profile.sqlite')
  let runId=''
  {
    using db=new TestMemory(path)
    db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
    const html='<title>Учебный регламент</title><main><h2>Глава 1. Контроль</h2><p>1. Перед испытанием специалист сверяет карту с журналом и фиксирует результат.</p></main>'
    const {core,document,luna,terra}=await open(db,html,learningOrigin)
    terra.rewrite=(name,json)=>name==='mansur_learning_review_v2' ? '{"findings":{},"questions":{},"practice":true}' : json
    try{
      const settings={locale:'ru',goal:'Глава 1. Как выполняют контроль?',preset:false,researcher,reviewer}
      const quote=core.agents.learningQuote(owner,document.id,settings)
      const done=await finish(core,launch(core,document.id,{...accepted(quote),...settings}).id)
      runId=done.id
      assert.equal(done.failure,'provider_schema_invalid')
      assert.equal(done.progress?.drafts?.length,1)
      assert.equal(done.progress?.batches.length,0)
      assert.equal(done.cost.held,0)
      assert.ok(done.cost.spent>0 && luna.calls.length===2)
    }finally{await core.stop()}
  }
  {
    using db=new TestMemory(path)
    db.recoverInterrupted()
    const {core,luna,terra}=await open(db)
    try{
      const original=core.agents.study(owner,runId)
      assert.equal(original.progress?.drafts?.length,1)
      assert.ok(core.agents.learningDiagnostics(owner,runId)[0]?.canReview)
      const quote=core.agents.learningSynthesis(owner,runId,{module:1},true) as LearningEstimate
      assert.equal(quote.calls,2)
      const done=await finish(core,startSaved(core,runId,1,quote).id)
      assert.equal(done.state,'completed',JSON.stringify(done.diagnostic))
      assert.equal(luna.calls.length,0)
      assert.deepEqual(terra.calls.map(({name})=>name),['mansur_learning_review_v2','mansur_learning_synthesis_v2'])
      assert.equal(done.progress?.drafts,undefined)
      assert.equal(done.cost.held,0)
      assert.equal(core.agents.study(owner,runId).cost.spent,original.cost.spent)
    }finally{await core.stop()}
  }
})

test('a paid follow-up draft takes priority over its earlier reviewed batch when the supplementary review fails',async()=>{
  using db=new TestMemory(':memory:')
  db.billing.setLimits(owner.userId,{requestCents:60,dayCents:100,monthCents:500})
  const html='<title>Макет измерительного прибора</title><main><h2>Глава 1. Точность</h2>'+
    Array.from({length:7},(_,i)=>'<p>'+(i+1)+'. Калибровка датчика выполняется на учебной шкале '+(i+1)+'.</p>').join('')+'</main>'
  const {core,document,luna,terra}=await open(db,html,learningOrigin)
  const custom={...settings,preset:false,goal:'Глава 1. Точность калибровки датчика'}
  terra.gap=true
  terra.rewrite=(name,json,input)=>name==='mansur_learning_review_v2' && input.supplement?.length ?
    '{"findings":{},"questions":{"q1":"true"},"practice":true,}' : json
  try{
    const quote=core.agents.learningQuote(owner,document.id,custom)
    const failed=await finish(core,launch(core,document.id,{...accepted(quote),...custom}).id)
    assert.equal(failed.failure,'provider_schema_invalid')
    assert.equal(failed.cost.held,0)
    assert.equal(failed.progress?.batches.length,1)
    assert.deepEqual(failed.progress?.drafts?.[0].supplement,[6])
    terra.rewrite=undefined
    terra.gap=false
    const continuedQuote=core.agents.learningSynthesis(owner,failed.id,{module:1},true) as LearningEstimate
    assert.equal(continuedQuote.calls,4)
    const after=luna.calls.length
    const result=await finish(core,startSaved(core,failed.id,1,continuedQuote).id)
    assert.equal(result.state,'completed',JSON.stringify(result.diagnostic))
    assert.equal(luna.calls.length-after,1)
    assert.equal(luna.calls.filter(({input})=>input.supplement?.length).length,1)
    assert.equal(terra.calls.filter(({input})=>input.supplement?.length).length,2)
    assert.equal(result.cost.held,0)
    assert.equal(db.billing.report(owner.userId).month.costNanos,failed.cost.spent+result.cost.spent)
  }finally{await core.stop()}
})
