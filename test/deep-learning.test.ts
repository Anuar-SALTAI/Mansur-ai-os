import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { MansurCore } from '../server/core.ts'
import { InternetTools } from '../server/internet/tools.ts'
import { PublicWebTransport } from '../server/internet/transport.ts'
import { extractDocument } from '../server/knowledge/extract.ts'
import { matchesIdentity } from '../server/knowledge/fallback.ts'
import { moduleCitations } from '../server/knowledge/lesson.ts'
import { dataSchemaVersion,initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { TestMemory,tempDirectory } from './fixtures/resources.ts'

const owner={userId:'local-owner',channel:'local-web',deviceId:'loopback'} as const
const origin='https://www.gov.kz/org/sko-airtau/documents/details/1054048?lang=ru'
const legacy='https://old.adilet.zan.kz/rus/docs/Z2400000106'
const stopSignal=new AbortController().signal
const mode={confirmed:true,locale:'ru',preset:true,goal:''}
const loadedBody=(content: string)=>'<title>Учебный макет №106-VIII</title><meta name="datePublished" content="2024-07-01">'+
  '<meta name="dateModified" content="2026-05-12"><meta name="legislationDateEntryIntoForce" content="2026-05-15"><main>'+content+'</main>'
const foot='<p>Сноска. Статья 11 изложена в редакции условного закона. Квалификационные требования, соответствие требованиям и подтверждение.</p>'
const body=loadedBody(
  '<h2 id="article7">Статья 7. Ограничения участия</h2>'+
  '<p>1. Участник не вправе участвовать, когда присутствует обстоятельство, указанное в учебной карточке.</p>'+
  '<p>2. Ограничение не распространяется на заранее заявленное исключение, обозначенное в испытательном сценарии.</p>'+
  '<h2 id="article10">Статья 10. Способы государственных закупок</h2>'+
  '<p>1. В учебном источнике перечислены способы: тестовый конкурс и тестовый аукцион.</p>'+
  '<p>2. Заказчик выбирает и применяет способ по условиям модельного задания.</p>'+
  '<h2 id="article11">Статья 11. Квалификационные требования к поставщикам</h2>'+
  foot.repeat(62)+'<h3 id="article11-requirements">Подтверждение требований</h3>'+
  '<p>3. Поставщик обязан соблюдать квалификационные требования и представить учебный комплект документов.</p>'+
  '<p>4. Соответствие требованиям подтверждается проверкой учебной справки о квалификации.</p>'+
  '<p>Примечание. Это пример для испытания интерфейса.</p>'+
  '<h2 id="article17">Статья 17. Заключение и исполнение договора</h2>'+
  '<p>1. Договор заключается путём подписания условного учебного комплекта сторонами.</p>'+
  '<p>2. Исполнение договора проверяется на этапах учебной приёмки и проверки обязательств.</p>',
)
function build(db: TestMemory,tools?: InternetTools) {
  return new MansurCore(db,new ModelRouter(new MockProvider()),undefined,undefined,tools)
}
function managed(core: MansurCore) {
  return (command: Record<string,unknown>)=>core.academy.manage(owner,{...command,confirmed:true})
}
function academyProgram(core: MansurCore) {
  const proposal=core.factory.propose(owner,{specialization:'TENDER AGENT',locale:'ru'})
  const selected=core.factory.view(owner).proposals.find(({id})=>id===proposal.id)!
  core.factory.manage(owner,{action:'approve',id:proposal.id,revision:selected.revision,passport:selected.passport,confirmed:true})
  return managed(core)({action:'tender',agent:proposal.id,version:'1',materials:[],budgetCents:5,deadline:'2090-01-01',renewalDays:30}).id
}
function capture(core: MansurCore,document: string,settings=mode) {
  const state=core.agents.documentLearning(owner,document,settings)
  assert.ok(!Array.isArray(state))
  return state
}
async function completed(core: MansurCore,id: string) {
  const deadline=AbortSignal.timeout(4500)
  for(;;){
    const state=core.agents.study(owner,id)
    if(!['working','queued'].includes(state.state))return state
    await delay(10,undefined,{signal:deadline})
  }
}

test('four law-shaped modules read substantive articles, omit editorial notes, review exact quotes and enter a versioned Academy draft',async()=>{
  using db=new TestMemory(':memory:')
  let fetches=0
  const resolver=async()=>[{address:'93.184.215.14',family:4}]
  const transport=new PublicWebTransport(resolver,async()=>{
    fetches++
    return {status:200,headers:{'content-type':'text/html'},body:(async function*(){yield Buffer.from(body)})(),close(){}}
  })
  const core=build(db,new InternetTools(transport))
  const manage=managed(core)
  try{
    db.setInternetPolicy(owner.userId,'confirm','wikimedia')
    const task=randomUUID()
    const conversation=db.create(owner.userId).id
    core.agents.start(owner,{id:task,conversation,locale:'ru',goal:'Изучить требования, ограничения, способы и договор.',memory:false,
      cloud:false,models:{master:'mock',researcher:'mock',reviewer:'mock'},budgetCents:0,publicUrls:[origin]})
    await core.agents.waitFor(task)
    const detail=core.agents.detail(owner,task)
    assert.equal(detail.state,'completed')
    const source=detail.research!.documents[0]
    assert.equal(fetches,1)
    db.setInternetPolicy(owner.userId,'off','wikimedia')
    const first=capture(core,source.id)
    const done=await completed(core,first.id)
    assert.equal(done.state,'completed')
    assert.deepEqual(done.modules.map(({scope})=>scope?.number),['10','7','11','17'])
    assert.deepEqual(done.cost,{spent:0,held:0})
    assert.equal(fetches,1)
    for(const module of done.modules){
      assert.equal(module.review.coverage,'substantive',JSON.stringify(module))
      assert.equal(module.review.citations,'matched')
      assert.equal(module.review.norms,'grounded')
      assert.equal(module.review.edition,'unconfirmed')
      assert.ok(module.controls.length>=2)
      assert.ok(module.example && module.practice)
      assert.ok(moduleCitations(module).every(({quote,passage,url})=>!quote.includes('изложена') && url?.includes('#article'+module.scope?.number) &&
        db.knowledge.byNumber(owner.userId,source.id,passage)?.text.includes(quote)))
    }
    const qualification=done.modules[2]
    assert.ok(qualification.review.editorial>30)
    assert.ok(qualification.review.extraScanned>1)
    assert.ok(qualification.requirements.some(({quote})=>quote.includes('обязан')))
    assert.ok(done.modules[1].restrictions.length && done.modules[1].exceptions.length)
    const selected=core.agents.document(owner,source.id,'11-бап',0)
    assert.ok(selected.passages.every(({scopes})=>scopes?.some(({kind,number})=>kind==='article' && number==='11')))
    const original=academyProgram(core)
    const command={action:'learning_modules',study:done.id,program:original,modules:[0,1,2,3],
      edition:'Учебная редакция',published:'2024-07-01',validUntil:'2090-01-01'}
    assert.throws(()=>core.academy.manage(owner,command),{code:'invalid_request'})
    const drafted=manage(command)
    assert.deepEqual(manage(command),drafted)
    assert.throws(()=>manage({...command,modules:[0,1]}),{code:'conflict'})
    const newProgramme=db.academy.program(owner.userId,drafted.id)
    assert.equal(newProgramme.state,'draft')
    assert.equal(newProgramme.budgetGroup,original)
    assert.equal(newProgramme.budgetCents,5)
    assert.equal(newProgramme.materialRefs.length,4)
    assert.ok(newProgramme.materialRefs.every((item)=>db.academy.material(owner.userId,item).status==='proposed'))
    const required=newProgramme.materialRefs[0]
    assert.throws(()=>manage({action:'verify_material',...required}),{academyReason:'learning_edition'})
    assert.throws(()=>manage({action:'approve_program',program:newProgramme.id}),{academyReason:'material_unverified'})
    assert.throws(()=>core.agents.study(owner,first.id,{action:'attest',confirmed:true,revision:'2026-01-01',effective:'2026-05-15',url:origin}),{code:'conflict'})
    const attested=core.agents.study(owner,first.id,{action:'attest',confirmed:true,revision:'2026-05-12',effective:'2026-05-15',url:origin})
    assert.equal(attested.edition?.url,origin)
    for(const reference of newProgramme.materialRefs)manage({action:'verify_material',...reference})
    manage({action:'approve_program',program:newProgramme.id})
    assert.equal(core.academy.view(owner).grants.length,0)
    assert.equal(db.billing.report(owner.userId).month.costNanos,0)
  }finally{await core.stop()}
})

test('references to other articles and editorial paragraphs do not pass scope or coverage review',async()=>{
  using db=new TestMemory(':memory:')
  const core=build(db)
  try{
    const sparse=loadedBody('<h2 id="article11">Статья 11. Квалификационные требования</h2>'+foot+
      '<h2 id="article17">Статья 17. Договор</h2><p>Поставщик обязан предоставить подтверждение квалификации по этому учебному сценарию.</p>')
    const indexed=await extractDocument({text:sparse,mime:'text/html',url:origin},stopSignal)
    const source=db.knowledge.save(owner.userId,indexed,'Статья 11').document
    const run=capture(core,source.id,{...mode,preset:false,goal:'Статья 11. Подтверждение квалификации'})
    const report=await completed(core,run.id)
    assert.equal(report.modules[0].review.coverage,'missing')
    assert.equal(report.modules[0].review.editorial,1)
    assert.deepEqual(moduleCitations(report.modules[0]),[])
    const program=academyProgram(core)
    assert.throws(()=>managed(core)({action:'learning_modules',study:run.id,program,modules:[0],
      edition:'Испытание',published:'2024-07-01',validUntil:'2090-01-01'}),{academyReason:'learning_evidence'})
  }finally{await core.stop()}
})

test('bilingual concepts retrieve a differently worded indexed document and the local worker is owner-scoped',async()=>{
  using db=new TestMemory(':memory:')
  const core=build(db)
  try{
    const text='<title>Учебная инструкция</title><main><h2>Глава 1. Точность</h2>'+
      '<p>Калибровка датчика выполняется перед испытанием и проверяется по контрольной шкале.</p>'+
      '<h2>Глава 2. Упаковка</h2><p>Упаковочные материалы утилизируют после доставки изделия в лабораторию.</p></main>'
    const source=db.knowledge.save(owner.userId,await extractDocument({text,mime:'text/html',name:'guide.html'},stopSignal),'').document
    const query='Өлшеу дәлдігі және датчик'
    const view=core.agents.document(owner,source.id,query,0)
    assert.match(view.passages[0].text,/Калибровка/u)
    const run=capture(core,source.id,{...mode,preset:false,locale:'kk',goal:'Өлшеу дәлдігі'})
    const report=await completed(core,run.id)
    assert.ok(moduleCitations(report.modules[0]).some(({quote})=>quote.includes('Калибровка')))
    assert.throws(()=>core.agents.study({...owner,userId:'remote-owner'},run.id),{code:'forbidden'})
  }finally{await core.stop()}
})

test('schema 19 becomes schema 20, a saved checkpoint resumes without discarding earlier modules',async()=>{
  using folder=tempDirectory('mansur-deep-learning-')
  const path=join(folder.path,'old.sqlite')
  {using before=new DatabaseSync(path);initializeSchema(before,0,19)}
  let document='',id='',conversation=''
  {
    using db=new TestMemory(path)
    assert.equal(dataSchemaVersion,20)
    conversation=db.create(owner.userId).id
    const {document:source}=db.knowledge.save(owner.userId,await extractDocument({text:body,mime:'text/html',url:origin},stopSignal),'')
    document=source.id
    const mode={locale:'ru' as const,objectives:[{title:'Проверить ограничения',aspects:['Ограничения']},{title:'Квалификация',aspects:['Квалификация']}]}
    const run=db.knowledge.learning.start(owner.userId,document,source.fingerprint,mode)
    id=run.id
    db.knowledge.learning.claim(owner.userId,id)
    db.knowledge.learning.checkpoint(owner.userId,run,{
      title:'Сохранённый checkpoint',theory:[],requirements:[],restrictions:[],exceptions:[],controls:[],example:'',practice:'',
      review:{authenticity:'publisher',citations:'insufficient',norms:'insufficient',coverage:'missing',aspects:[],edition:'unconfirmed',
        scanned:0,extraScanned:0,editorial:0,notes:0},
    })
  }
  {
    using db=new TestMemory(path)
    db.recoverInterrupted()
    const core=build(db)
    try{
      assert.ok(db.find(owner.userId,conversation))
      assert.equal(core.agents.study(owner,id).state,'paused')
      assert.equal(core.agents.document(owner,document,'',0).document.id,document)
      core.agents.study(owner,id,{action:'resume',confirmed:true})
      const done=await completed(core,id)
      assert.equal(done.state,'completed')
      assert.equal(done.modules.length,2)
      assert.equal(done.modules[0].title,'Сохранённый checkpoint')
      assert.equal(done.modules[1].title,'Квалификация')
    }finally{await core.stop()}
  }
})

test('the old Adilet-shaped header identifies the formal number even beyond navigation and ignores amendment mentions',async()=>{
  const intro=Array.from({length:12},(_,i)=>'<p>Подсказка портала номер '+i+'</p>').join('')
  const formal='<p>Закон Республики Казахстан от 1 июля 2024 года №106‑VІІІ ЗРК.</p>'
  const parse=async(content: string)=>extractDocument({url:legacy,mime:'text/html',text:'<title>О государственных закупках · ИПС Әділет</title><main>'+content+'</main>'},stopSignal)
  assert.ok(matchesIdentity(await parse(intro+formal+foot),'106-VIII'))
  const structured=await parse('<p itemprop="legislationIdentifier">№ 106-VIII</p><p>Учебный проверяемый источник.</p>')
  assert.ok(matchesIdentity(structured,'106-VIII'))
  assert.equal(matchesIdentity(await parse(intro+foot+'<p>Редакционное дополнение находится отдельно.</p>'),'106-VIII'),false)
  assert.equal(matchesIdentity(await parse(intro+formal.replace('106','1106')+foot),'106-VIII'),false)
})
