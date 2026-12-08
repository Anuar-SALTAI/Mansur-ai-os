import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { documentByteLimit } from '../shared/knowledge.ts'
import { MansurCore } from '../server/core.ts'
import { HOST, integrationApi } from '../server/http.ts'
import { InternetTools } from '../server/internet/tools.ts'
import { PublicWebTransport } from '../server/internet/transport.ts'
import type { PdfReader } from '../server/knowledge/extract.ts'
import { dataSchemaVersion,initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { supervisePdf } from '../scripts/pdf-supervisor.ts'
import { closeTestServer,TestMemory,tempDirectory } from './fixtures/resources.ts'

const owner = {userId:'local-owner',channel:'local-web',deviceId:'loopback'} as const
const foreign = {...owner,userId:'other-owner'}
const credentials = 'synthetic testing phrase for local research'
const law = 'https://adilet.zan.kz/rus/docs/Z2400000106'
const safe = 'https://public.example.org'
const signal = new AbortController().signal
const mocks = {master:'mock',researcher:'mock',reviewer:'mock'}
const address = async () => [{address:'93.184.215.14',family:4}]
const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
const html = '<title>Учебный правовой документ</title><meta name="datePublished" content="2024-07-01">'+
  '<meta property="article:modified_time" content="2026-05-09T08:00:00Z"><meta name="legislationDateEntryIntoForce" content="2025-01-01">'+
  '<main><h2 id="article-one">Статья 1. Общие положения</h2><p>1. Это синтетический источник для проверки приложения.</p>'+
  '<script>not_part_of_the_passage()</script><section hidden><p>hidden-part</p></section>'+
  Array.from({length:100},(_,i)=>'<p>Раздел вспомогательных сведений '+i+'. Текст о порядке архивного хранения. '.repeat(18)+'</p>').join('')+
  '<h2 id="article-last">Статья 12. Квалификационные требования</h2><ol><li>2. Поставщик представляет подтверждение квалификации.</li></ol>'+
  '<p><a href="#article-one">См. статью 1</a></p></main>'

function response(status: number, mime: string, data: string | Buffer, fields: Record<string,string> = {}) {
  return {status,headers:{'content-type':mime,...fields},body:(async function*(){yield Buffer.from(data)})(),close(){}}
}

function core(db: TestMemory, tools?: InternetTools) {
  return new MansurCore(db,new ModelRouter(new MockProvider()),undefined,undefined,tools)
}

function taskFor(db: TestMemory, fields: Record<string,unknown> = {}) {
  return {id:randomUUID(),conversation:db.create(owner.userId).id,goal:'Квалификационные требования: что представляет поставщик?',
    locale:'ru',models:mocks,cloud:false,memory:false,budgetCents:0,...fields}
}

function textPdf(...pages: string[]) {
  const annotation = 4 + pages.length * 2
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count '+pages.length+' /Kids ['+pages.map((_,index)=>(4+index*2)+' 0 R').join(' ')+'] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  pages.forEach((text,index)=>{
    const id=4+index*2
    const content='BT /F1 12 Tf 35 730 Td ('+text+') Tj ET'
    const link = index === pages.length-1 ? ' /Annots ['+annotation+' 0 R]' : ''
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(id+1)+' 0 R'+link+' >>')
    objects.push('<< /Length '+Buffer.byteLength(content)+' >>\nstream\n'+content+'\nendstream')
  })
  objects.push('<< /Type /Annot /Subtype /Link /Rect [35 700 240 750] /A << /S /URI /URI (https://public.example.org/calibration) >> >>')
  let value='%PDF-1.4\n'
  const offsets=objects.map((object,index)=>{
    const position=Buffer.byteLength(value)
    value+=(index+1)+' 0 obj\n'+object+'\nendobj\n'
    return position
  })
  const xref=Buffer.byteLength(value)
  value+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'
  value+=offsets.map((offset)=>String(offset).padStart(10,'0')+' 00000 n \n').join('')
  value+='trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n'
  return Buffer.from(value)
}

const pdfReader: PdfReader = (bytes)=>new Promise((resolve,reject)=>{
  const supervisor = supervisePdf(fileURLToPath(new URL('..',import.meta.url)),({data:raw,problem})=>{
    const data = raw as (Awaited<ReturnType<PdfReader>> & {problem?: string}) | undefined
    if (data && !data.problem) resolve(data)
    else reject(new Error(data?.problem ?? problem ?? 'PDF fixture failed'))
  })
  supervisor.receive({id:randomUUID(),pdf:'read',base64:bytes.toString('base64')},false)
})

test('the approved adilet URL is a read, indexed by article, with no search or paid request',async()=>{
  using db = new TestMemory(':memory:')
  const calls: string[] = []
  const transport = new PublicWebTransport(address,async(url)=>{
    calls.push(url.href)
    return response(200,'text/html; charset=utf-8',html)
  })
  const app = core(db,new InternetTools(transport))
  const task = taskFor(db,{publicQuery:law})
  assert.throws(()=>app.agents.start(owner,task),{code:'internet_off'})
  db.setInternetPolicy(owner.userId,'confirm','wikimedia')
  app.agents.start(owner,task)
  await app.agents.waitFor(task.id)
  const done = app.agents.detail(owner,task.id)
  assert.deepEqual(calls,[law])
  assert.deepEqual(done.cost,{spent:0,held:0})
  assert.equal(done.state,'completed')
  assert.equal(done.research?.outcome,'insufficient')
  assert.equal(done.operations.find(({kind})=>kind==='web.fetch')?.state,'done')
  assert.match(done.evidence[0].text,/Поставщик представляет/u)
  assert.ok(done.evidence[0].text.length<=3000)
  const doc=done.research!.documents[0]
  assert.equal(doc.origin,'publisher')
  assert.equal(doc.coverage,'extracted')
  assert.ok(doc.sections>40)
  assert.equal(doc.published,'2024-07-01')
  assert.equal(doc.revised,'2026-05-09')
  assert.equal(doc.effective,'2025-01-01')
  const index = app.agents.document(owner,doc.id,'квалификационные требования',0)
  assert.equal(index.passages[0].heading,'Статья 12. Квалификационные требования')
  assert.equal(index.passages[0].anchor,'article-last')
  assert.ok(index.passages.some(({links})=>links.some(({url})=>url===law+'#article-one')))
  assert.equal(index.draft.sections.includes(index.passages[0].number),true)
  assert.throws(()=>app.agents.document(foreign,doc.id,'',0),{code:'forbidden'})
  assert.ok(!JSON.stringify(index).includes('not_part_of_the_passage'))
  assert.ok(!JSON.stringify(index).includes('hidden-part'))
  const command = {action:'document_material',document:doc.id,edition:doc.revised,published:doc.published,
    validUntil:'2035-01-01',specialization:'TENDER AGENT'}
  assert.throws(()=>app.academy.manage(owner,command),{code:'invalid_request'})
  const { id } = app.academy.manage(owner,{...command,confirmed:true})
  const material = db.academy.material(owner.userId,{id,version:1})
  assert.equal(material.cloud,false)
  assert.equal(material.status,'proposed')
  assert.equal(material.source,law)
  assert.match(material.text,/Квалификационные требования/u)
  assert.deepEqual(app.academy.manage(owner,{...command,confirmed:true}),{id})
  app.academy.manage(owner,{action:'verify_material',id,version:1,confirmed:true})
  assert.equal(db.academy.material(owner.userId,{id,version:1}).status,'verified')
  await app.stop()
})

test('unread explicit URLs keep typed failures and cannot yield an Academy draft',async()=>{
  using db=new TestMemory(':memory:')
  const calls:string[]=[]
  const transport = new PublicWebTransport(address,async(url)=>{
    calls.push(url.href)
    switch(url.pathname) {
      case '/deny': return response(403,'text/html','')
      case '/bad': return response(200,'image/svg+xml',svg)
      case '/empty': return response(200,'text/html','<main><script>skip</script></main>')
      default: return response(404,'text/plain','Not found')
    }
  })
  const app=core(db,new InternetTools(transport))
  db.setInternetPolicy(owner.userId,'auto','wikimedia')
  const targets=[safe+'/deny',safe+'/bad',safe+'/empty']
  const denied=taskFor(db,{publicUrls:targets})
  app.agents.start(owner,denied)
  await app.agents.waitFor(denied.id)
  const done=app.agents.detail(owner,denied.id)
  assert.equal(done.state,'completed')
  assert.equal(done.research?.outcome,'insufficient')
  assert.deepEqual(done.research?.documents,[])
  assert.deepEqual(done.research?.failures.map(({reason,status})=>[reason,status]),[['blocked',403],['format',undefined],['text',undefined]])
  assert.deepEqual(calls,targets)
  assert.equal(done.evidence.some(({source})=>source.read),false)
  assert.throws(()=>app.agents.start(owner,taskFor(db,{publicUrls:['http://127.0.0.1/secret']})),{code:'internet_target'})
  await app.stop()
})

test('transport distinguishes incomplete bodies, unsafe redirect, HTTP, oversize, malformed charset and deadline',async()=>{
  const graph:Record<string,ReturnType<typeof response>> = {
    '/short':response(200,'text/plain','x',{'content-length':'19'}),
    '/nested':response(302,'text/plain','',{location:'http://127.0.0.1/'}),
    '/http':response(404,'text/html',''),
    '/large':response(200,'text/plain','',{'content-length':String(documentByteLimit+1)}),
    '/charset':response(200,'text/plain; charset=utf-8',Buffer.from([0xff])),
  }
  const transport=new PublicWebTransport(address,async(url)=>graph[url.pathname])
  for (const [path,reason] of [['/short','incomplete'],['/nested','blocked'],['/http','http'],['/large','size'],['/charset','format']])
    await assert.rejects(transport.get(safe+path,{signal,format:'document'}),{reason})
  const slow=new PublicWebTransport(async()=>{await delay(100);return address()},async()=>response(200,'text/plain','test'),20)
  await assert.rejects(slow.get(safe,{signal,format:'document'}),{reason:'timeout'})
  const unreachable=new PublicWebTransport(async()=>{throw new Error('synthetic resolver outage')})
  await assert.rejects(unreachable.get(safe,{signal,format:'document'}),{reason:'network'})
})

test('PDF import through bounded parser, multi-page FTS, local API authorization and case review',async()=>{
  using db=new TestMemory(':memory:')
  const app=core(db,new InternetTools(undefined,undefined,pdfReader))
  const server=integrationApi({core:()=>app,password:credentials})
  try {
    server.listen(0,HOST)
    await once(server,'listening')
    const address=server.address()
    assert.ok(address && typeof address==='object')
    const origin='http://'+HOST+':'+address.port
    const endpoint=origin+'/api/v1'
    const path=endpoint+'/research-documents?name=CameraGuide.pdf'
    const audioFixture=textPdf('Chapter 1. Camera calibration for optics.','Chapter 2. Define measurable captions for a video.')
    assert.equal((await fetch(path)).status,401)
    const login=await fetch(endpoint+'/session',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({password:credentials})})
    const { token }=await login.json() as {token:string}
    const headers={Origin:origin,Authorization:'Bearer '+token,'Content-Type':'application/pdf'}
    assert.equal((await fetch(path,{method:'POST',headers:{...headers,Origin:'https://other.example.org'},body:new Uint8Array(audioFixture)})).status,403)
    const result=await fetch(path,{method:'POST',headers,body:new Uint8Array(audioFixture)})
    assert.equal(result.status,201,JSON.stringify(await result.clone().json()))
    const { id }=await result.json() as {id:string}
    const found=app.agents.document(owner,id,'measurable captions',0)
    assert.equal(found.document.origin,'import')
    assert.equal(found.document.pages,2)
    assert.equal(found.passages[0].page,2)
    assert.match(found.passages[0].text,/measurable captions/u)
    assert.equal(found.passages[0].links[0]?.url,safe+'/calibration')
    assert.equal(app.agents.documents(owner).length,1)
    const fake=await fetch(path,{method:'POST',headers,body:'this is not a PDF'})
    assert.equal(fake.status,400)
    assert.equal((await fake.json() as {documentProblem:string}).documentProblem,'format')
    assert.equal((await fetch(endpoint+'/research-documents/'+id,{method:'DELETE',headers})).status,204)
    assert.throws(()=>app.agents.document(owner,id,'captions',0),{code:'not_found'})
  } finally { await app.stop(); await closeTestServer(server) }
})

test('migration from schema 18 preserves owner data and the new section index survives restart',async()=>{
  using folder=tempDirectory('mansur-knowledge-')
  const file=join(folder.path,'old.sqlite')
  {
    using old = new DatabaseSync(file)
    initializeSchema(old,0,18)
    assert.equal(old.prepare('PRAGMA user_version').get()?.user_version,18)
  }
  let id:string
  let conversation:string
  {
    using db = new TestMemory(file)
    assert.equal(dataSchemaVersion,20)
    const app=core(db)
    conversation=db.create(owner.userId).id
    const lines='Chapter 1. Video channel\nThis guide is a fixture.\n'+'Изучение аудиторий и оформление титров.\n'.repeat(180)
    id=(await app.agents.importDocument(owner,'text/plain','captions.txt',Buffer.from(lines),signal)).id
    await app.stop()
  }
  {
    using db = new TestMemory(file)
    const app=core(db)
    assert.ok(db.find(owner.userId,conversation))
    assert.match(app.agents.document(owner,id,'оформление титров',0).passages[0].text,/оформление титров/u)
    await app.stop()
  }
})

test('generic agent search filters incidental matches and detects changed publisher editions',async()=>{
  using db=new TestMemory(':memory:')
  const visited:string[]=[]
  let revision='2026-05-09'
  const transport = new PublicWebTransport(address,async(url)=>{
    visited.push(url.pathname)
    if (url.pathname.includes('/search/')) return response(200,'application/json',JSON.stringify({pages:[
      {key:'Ship_Camera',title:'Camera at the harbour',excerpt:'A historical camera at an unrelated harbour.'},
      {key:'Current_Guide',title:'Camera calibration',excerpt:'Camera calibration and lens evaluation for training.'},
    ]}))
    return response(200,'text/html','<title>Camera calibration</title><meta name="dateModified" content="'+revision+'">'+
      '<main><h2>Chapter 2. Calibration</h2><p>Camera calibration measures lens distortion against a reference chart.</p></main>')
  })
  const app=core(db,new InternetTools(transport))
  db.setInternetPolicy(owner.userId,'confirm','wikimedia')
  const existing=taskFor(db,{goal:'Camera calibration',publicQuery:'Camera calibration'})
  app.agents.start(owner,existing)
  await app.agents.waitFor(existing.id)
  const first=app.agents.detail(owner,existing.id)
  assert.ok(first.evidence.every(({source})=>!source.url.includes('Ship_Camera')))
  assert.ok(!visited.some((path)=>path.includes('Ship_Camera')))
  const old=first.research!.documents.find(({url})=>url?.includes('Current_Guide'))!
  assert.equal(old.revised,revision)
  revision='2026-07-09'
  const reread=taskFor(db,{goal:'Camera calibration',publicUrls:[old.url]})
  app.agents.start(owner,reread)
  await app.agents.waitFor(reread.id)
  assert.equal(app.agents.detail(owner,reread.id).research?.documents[0].revisionCheck?.state,'dated_change')
  await app.stop()
})

test('emergency stop cancels an explicit read before indexing or additional requests',async()=>{
  using db=new TestMemory(':memory:')
  let started:()=>void=()=>{}
  const gate=new Promise<void>((resolve)=>{started=resolve})
  let calls=0
  const transport=new PublicWebTransport(address,async(_url,_addr,_headers,signal)=>{
    calls++
    started()
    await delay(1000,undefined,{signal})
    return response(200,'text/html',html)
  })
  const app=core(db,new InternetTools(transport))
  db.setInternetPolicy(owner.userId,'confirm','wikimedia')
  const task=taskFor(db,{publicUrls:[safe+'/one',safe+'/two']})
  app.agents.start(owner,task)
  await gate
  app.agents.control(owner,{action:'stop',confirmed:true})
  await app.agents.waitFor(task.id)
  assert.equal(calls,1)
  const done=app.agents.detail(owner,task.id)
  assert.equal(done.state,'cancelled')
  assert.deepEqual(done.research?.documents,[])
  assert.equal(done.operations.find(({kind})=>kind==='web.fetch')?.state,'cancelled')
  assert.deepEqual(done.cost,{spent:0,held:0})
  await app.stop()
})
