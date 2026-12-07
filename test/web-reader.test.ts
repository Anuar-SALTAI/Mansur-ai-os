import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'
import { docxMime,suggestedAlternatives } from '../shared/knowledge.ts'
import { defaultVoice } from '../shared/voice.ts'
import { supervisePdf } from '../scripts/pdf-supervisor.ts'
import { MansurCore } from '../server/core.ts'
import { InternetTools } from '../server/internet/tools.ts'
import { PublicWebTransport } from '../server/internet/transport.ts'
import { extractDocument,type DocxReader,type DocxText } from '../server/knowledge/extract.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { TestMemory } from './fixtures/resources.ts'

const owner={userId:'local-owner',channel:'local-web',deviceId:'loopback'} as const
const law='https://adilet.zan.kz/rus/docs/Z2400000106'
const old='https://old.adilet.zan.kz/rus/docs/Z2400000106'
const other='https://www.gov.kz/org/sko-airtau/documents/details/1054048?lang=ru'
const meta='https://zan.gov.kz/api/documents/198415/rus/meta'
const shell='<title>Public document reader</title><main id="root"></main><script>const start = true</script>'
const lawHtml=(number='106-VIII')=>'<title>Учебная фикстура №'+number+'</title><meta itemprop="dateModified" content="2026-01-01">'+
  '<meta itemprop="legislationDateEntryIntoForce" content="2025-01-01"><main>'+
  Array.from({length:32},(_,i)=>'<h2 id="article-'+(i+1)+'">Статья '+(i+1)+'. Раздел испытания</h2><ol start="2">'+
    '<li>Демонстрационное условие '+(i+1)+' сверяется с самим документом.</li></ol>').join('')+'</main>'
const availableAddress=async()=>[{address:'93.184.215.14',family:4}]
const signal=new AbortController().signal
function response(html:string,status=200,mime='text/html') {
  return {status,headers:{'content-type':mime},body:(async function*(){yield Buffer.from(html)})(),close(){}}
}
function setup(db:TestMemory,tools?:InternetTools) {
  const app=new MansurCore(db,new ModelRouter(new MockProvider()),undefined,undefined,tools)
  db.setInternetPolicy(owner.userId,'confirm','wikimedia')
  return app
}
function request(db:TestMemory,fields:Record<string,unknown>={}) {
  return {id:randomUUID(),conversation:db.create(owner.userId).id,goal:'Учебная проверка статьи 32, разделы и условия.',locale:'ru',
    models:{master:'mock',researcher:'mock',reviewer:'mock'},cloud:false,memory:false,budgetCents:0,publicUrls:[law],...fields}
}

test('a dynamic shell is classified and the browser is opt-in; copy restrictions cannot trigger rendering',async()=>{
  let runs=0
  const render=async()=>{
    runs++
    return lawHtml()
  }
  const input={mime:'text/html',text:shell,url:law}
  await assert.rejects(extractDocument(input,signal,undefined,{render}),{reason:'javascript'})
  const rendered=await extractDocument({...input,browser:true},signal,undefined,{render})
  assert.equal(rendered.info.reader,'browser')
  assert.equal(rendered.info.coverage,'partial')
  assert.equal(rendered.info.sections,32)
  await assert.rejects(extractDocument({...input,text:shell+'<div oncopy="return false"></div>',browser:true},signal,undefined,{render}),{reason:'blocked'})
  await assert.rejects(extractDocument({...input,browser:true,browserBlocked:true},signal,undefined,{render}),{reason:'blocked'})
  await assert.rejects(extractDocument({...input,browser:true},signal),{reason:'render_unavailable'})
  assert.equal(runs,1)
})

test('approved official fallback validates identity, compares edition and scans every indexed section',async()=>{
  using db=new TestMemory(':memory:')
  const calls:string[]=[]
  const transport=new PublicWebTransport(availableAddress,async(url)=>{
    calls.push(url.href)
    if(url.href===law)return response(shell)
    if(url.href===meta)return response(JSON.stringify({document:{identifier:'106-VIII',title:'Карточка испытания №106-VIII',
      revised:'2026-02-01',effective:'2025-01-01'}}),200,'application/json')
    return response(url.href===other ? lawHtml('105-VIII') : lawHtml())
  })
  const app=setup(db,new InternetTools(transport))
  assert.ok(suggestedAlternatives(law)?.urls.includes(meta))
  const caseStudy=request(db,{fallback:{urls:[old,meta,other],identifier:'106-VIII'}})
  app.agents.start(owner,caseStudy)
  await app.agents.waitFor(caseStudy.id)
  const task=app.agents.detail(owner,caseStudy.id)
  assert.deepEqual(calls,[law,old,meta,other])
  assert.equal(task.state,'completed')
  assert.deepEqual(task.cost,{spent:0,held:0})
  assert.equal(task.research?.outcome,'insufficient')
  assert.deepEqual(task.research?.failures.map(({reason})=>reason),['javascript','metadata_only','identity'])
  const [doc]=task.research!.documents
  assert.equal(doc.url,old)
  assert.equal(doc.fallback?.edition,'different')
  assert.equal(doc.fallback?.original,law)
  assert.deepEqual(doc.fallback?.reference,{revised:'2026-02-01',effective:'2025-01-01',source:meta})
  const inspection=app.agents.document(owner,doc.id,'Статья 32',0)
  assert.equal(inspection.draft.study?.scanned,32)
  assert.equal(inspection.draft.study?.topics,32)
  assert.equal(inspection.draft.study?.review,'limited')
  assert.ok(inspection.draft.study!.references.some(({url})=>url===old+'#article-32'))
  assert.ok(inspection.passages.some(({number,text})=>number===32 && text.includes('2. Демонстрационное')))
  const queued=app.academy.manage(owner,{action:'document_material',confirmed:true,document:doc.id,edition:'Учебная версия',
    published:'2024-07-01',validUntil:'2035-01-01',specialization:'TENDER AGENT'})
  assert.equal(db.academy.material(owner.userId,{id:queued.id,version:1}).status,'proposed')
  assert.throws(()=>app.agents.start(owner,request(db,{fallback:{urls:['https://www.example.org/source'],identifier:'106-VIII'}})),{code:'internet_target'})
  await app.stop()
})

test('a public JSON API supplies structured text and dates, and unrelated metadata never becomes a source',async()=>{
  const headers={mime:'application/json',url:other}
  const json={document:{title:'Manual No 42-A',identifier:'42-A',published:'2024-01-01',
    sections:[{title:'Chapter 2. Installation',text:'2. Configuration is read from the approved input.'}]}}
  const result=await extractDocument({...headers,text:JSON.stringify(json)},signal)
  assert.equal(result.info.reader,'api')
  assert.equal(result.info.published,'2024-01-01')
  assert.match(result.passages[0].text,/2\. Configuration/u)
  await assert.rejects(extractDocument({...headers,text:'{"title":"Only metadata","number":42}'},signal),{reason:'metadata_only'})
})

function zip(files:Record<string,string>) {
  const pieces:Buffer[]=[],entries:Buffer[]=[]
  let offset=0
  for(const [path,text] of Object.entries(files)){
    const name=Buffer.from(path), data=Buffer.from(text)
    const local=Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20,4)
    local.writeUInt32LE(crc32(data),14)
    local.writeUInt32LE(data.length,18)
    local.writeUInt32LE(data.length,22)
    local.writeUInt16LE(name.length,26)
    const central=Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20,4)
    central.writeUInt16LE(20,6)
    central.writeUInt32LE(crc32(data),16)
    central.writeUInt32LE(data.length,20)
    central.writeUInt32LE(data.length,24)
    central.writeUInt16LE(name.length,28)
    central.writeUInt32LE(offset,42)
    pieces.push(local,name,data)
    entries.push(central,name)
    offset+=local.length+name.length+data.length
  }
  const table=Buffer.concat(entries),end=Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length/2,8)
  end.writeUInt16LE(entries.length/2,10)
  end.writeUInt32LE(table.length,12)
  end.writeUInt32LE(offset,16)
  return Buffer.concat([...pieces,table,end])
}

const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const typeFile='<Types><Override ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
const docx:DocxReader=(data)=>new Promise((resolve,reject)=>{
  const helper=supervisePdf(fileURLToPath(new URL('..',import.meta.url)),({data:raw,problem})=>{
    const reply=raw as DocxText & {problem?:string}
    if(reply && !reply.problem)resolve(reply)
    else reject(Object.assign(new Error(problem ?? reply?.problem ?? 'read failed'),{reason:problem ?? reply?.problem}))
  })
  helper.receive({pdf:'read',mode:'docx',id:randomUUID(),base64:data.toString('base64')},false)
})

test('the restricted DOCX helper reads numbered sections and explicit page breaks and rejects oversized entries',async()=>{
  const content='<w:document xmlns:w="'+ns+'"><w:body>'+
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter 1. Local fixture</w:t></w:r></w:p>'+
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>Parent requirement</w:t></w:r></w:p>'+
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="5"/></w:numPr></w:pPr><w:r><w:t>Nested requirement</w:t></w:r></w:p>'+
    '<w:p><w:r><w:br w:type="page"/><w:t>Final test section on page two.</w:t></w:r></w:p></w:body></w:document>'
  const lists='<w:numbering xmlns:w="'+ns+'"><w:abstractNum w:abstractNumId="3">'+
    '<w:lvl w:ilvl="0"><w:start w:val="2"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>'+
    '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>'+
    '</w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="3"/></w:num></w:numbering>'
  const bytes=zip({'[Content_Types].xml':typeFile,'word/document.xml':content,'word/numbering.xml':lists})
  const out=await extractDocument({bytes,mime:docxMime,text:'',name:'fixture.docx'},signal,undefined,{docx})
  assert.equal(out.info.pages,2)
  assert.match(out.passages[0].text,/2\. Parent requirement\n2\.1\. Nested requirement/u)
  assert.equal(out.passages.at(-1)?.page,2)
  await assert.rejects(docx(zip({'[Content_Types].xml':typeFile,'word/document.xml':content,'word/numbering.xml':' '.repeat(262145)}),signal),{reason:'size'})
})

test('Office excludes low-level failure duplicates and the global ledger explains a retained STT reserve',()=>{
  using db=new TestMemory(':memory:')
  const id=randomUUID()
  const job=request(db)
  db.agents.create(owner.userId,{...job,cloud:false,locale:'ru',models:{master:'mock',researcher:'mock',reviewer:'mock'}})
  const assignment=db.agents.beginAssignment(owner.userId,job.id,'researcher','research','mock')
  db.agents.operation(owner.userId,job.id,assignment,'researcher',id,'web.fetch','started')
  db.agents.operation(owner.userId,job.id,assignment,'researcher',id,'web.fetch','failed')
  db.agents.closeAssignment(owner.userId,job.id,assignment,'researcher','research','failed',undefined,'internet_unavailable')
  db.agents.end(owner.userId,job.id,'failed')
  const office=db.accountability.events(owner.userId).filter((entry)=>entry.task===job.id && entry.state==='error')
  assert.deepEqual(office.map(({phase})=>phase).sort(),['research','task'])
  assert.equal(db.agents.detail(owner.userId,job.id)?.operations[0].state,'failed')
  const turn=randomUUID()
  db.setVoiceSettings(owner.userId,{...defaultVoice,enabled:true,stt:'azure',azureAudioConsent:true})
  db.beginVoiceOperation(owner.userId,job.conversation,turn,'stt',true,null,{
    model:'fixture-stt',tariffVersion:'approved-quote',openedAt:Date.now(),maxNanos:4_166_667,stage:'stt',
  })
  assert.equal(db.billing.report(owner.userId).activeReserveNanos,4_166_667)
  db.finishVoiceOperation(owner.userId,job.conversation,turn,'failed','unconfirmed')
  const report=db.billing.report(owner.userId)
  assert.equal(report.pendingNanos,4_166_667)
  assert.equal(report.activeReserveNanos,0)
  assert.equal(report.unconfirmedReserveNanos,4_166_667)
  assert.equal(report.unconfirmedReserveCount,1)
  assert.equal(report.pending[0].stage,'stt')
  assert.equal(report.pending[0].tariffVersion,'approved-quote')
  assert.equal(report.month.costNanos,0)
})
