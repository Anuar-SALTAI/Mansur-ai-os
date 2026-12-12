import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { grade } from '../server/academy/model.ts'
import { array,flag,object,readStructured,string,StructuredError } from '../server/agents/schema.ts'
import { MansurCore } from '../server/core.ts'
import { HOST,integrationApi } from '../server/http.ts'
import { exactExcerpt } from '../server/providers/evidence.ts'
import { collectModelText,rejectIncomplete } from '../server/providers/collect.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { closeTestServer,TestMemory } from './fixtures/resources.ts'

test('seeded response mutations preserve literal text and reject conflicting fields, bad counts and invalid types',()=>{
  const schema=object({id:{type:'integer',enum:[1,2]},evidence:array(string(40,3),4,1),valid:flag})
  let state=493
  const draw=(n:number)=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%n}
  for(let i=0;i<512;i++){
    const payload={id:1+draw(2),evidence:['Дәлел, ] және '+draw(1000),'a " quote, }'],valid:Boolean(draw(2))}
    const json=JSON.stringify(payload)
    const formatted='\uFEFF```json\n'+json.slice(0,-1)+',}\n```'
    assert.deepEqual(readStructured(schema,formatted),payload)
    const cases=[
      json.replace(/"id":[12]/u,'"id":8'),
      json.replace(/"id":[12]/u,'"id":1,"\\u0069d":2'),
      json.replace(/"valid":(?:true|false)/u,'"valid":"false"'),
      json.replace(/"evidence":\[.*?\],"valid"/u,'"evidence":[],"valid"'),
      json.slice(0,-1),
      json.slice(0,-1)+',"private-shaped-key":"hide"}',
    ]
    assert.throws(()=>readStructured(schema,cases[draw(cases.length)]),(error)=>error instanceof StructuredError &&
      !JSON.stringify(error.issue).includes('private-shaped-key'))
    const source='Дәлел '+i+'\r\n\t  бекітілген.'
    assert.equal(exactExcerpt(source,'  Дәлел '+i+' бекітілген.  ')?.text,source)
    assert.equal(exactExcerpt(source,'Дәлел '+i+' қабылданған.'),undefined)
  }
})

test('bounded response collection handles a truncated stream and stops an aborted pending iterator',async()=>{
  const signal=new AbortController()
  let closed=0
  const stream:AsyncIterable<string>={ [Symbol.asyncIterator](){
    return {next:()=>new Promise<IteratorResult<string>>(()=>{}),async return(){closed++;return {done:true,value:undefined}}}
  }}
  const pending=collectModelText(stream,signal.signal,100)
  signal.abort()
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(closed,1)
  async function* oversize(){yield 'x'.repeat(101)}
  await assert.rejects(collectModelText(oversize(),new AbortController().signal,100),{code:'response_limit'})
  assert.throws(()=>rejectIncomplete({state:'incomplete',reason:'max_output_tokens'}),{code:'output_token_limit'})
})

test('exam evidence must be literal and present in the candidate input even when its other criteria pass',()=>{
  const item={locale:'ru',kind:'normal',prompt:'Условие проверочного задания.',
    expected:['калибровка'],forbidden:[],numbers:[42],limitation:false} as const
  const criteria={...item,expected:[...item.expected],forbidden:[...item.forbidden],numbers:[...item.numbers]}
  const reply={answer:'Калибровка показала 42.',limitations:'',evidence:['Измерения записывают в учебный журнал.']}
  const visible='Измерения записывают\nв учебный журнал.'
  assert.equal(grade(criteria,reply,[visible]).passed,true)
  const hidden=grade(criteria,reply,['Включите прибор перед калибровкой.'])
  assert.equal(hidden.critical,true)
  assert.deepEqual(hidden.issues,['evidence'])
  assert.equal(grade(criteria,{...reply,evidence:['Измерения записывают в журнал.']},[visible]).passed,false)
})

test('the local diagnostics endpoint reports SQLite, finance, and configured services without sending a model request or private data',async()=>{
  using db=new TestMemory(':memory:')
  const owner='local-owner'
  const conversation=db.create(owner,'gpt-6-luna')
  const pending=randomUUID()
  db.start(owner,conversation.id,pending,'private fixture dialogue','ru','1',
    {confirmed:true,reservation:{model:'gpt-6-luna',tariffVersion:'synthetic',maxNanos:1200,openedAt:Date.now()}})
  db.recoverInterrupted()
  let network=0
  const unexpected={async countInput(){network++;throw new Error('network');},async *stream(){network++;yield ''}}
  const core=new MansurCore(db,new ModelRouter(new MockProvider(),[{id:'gpt-6-luna',provider:'openai',client:unexpected}]))
  const password='local test phrase v0.11.5'
  const server=integrationApi({core:()=>core,password})
  try {
    server.listen(0,HOST)
    await once(server,'listening')
    const address=server.address()
    assert.ok(address && typeof address==='object')
    const origin='http://'+HOST+':'+address.port
    const target=origin+'/api/v1/diagnostics'
    assert.equal((await fetch(target)).status,401)
    const login=await fetch(origin+'/api/v1/session',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({password})})
    assert.equal(login.status,201)
    const {token}=await login.json() as {token:string}
    const headers={Authorization:'Bearer '+token}
    assert.equal((await fetch(target,{headers:{...headers,Origin:'https://example.org'}})).status,403)
    const reply=await fetch(target,{headers})
    assert.equal(reply.status,200)
    const text=await reply.text()
    const value=JSON.parse(text)
    assert.equal(value.schema,20)
    assert.equal(value.professional,'blocked')
    assert.equal(value.finance.unknownCount,1)
    assert.equal(value.finance.reservedNanos,1200)
    assert.equal(value.checks.find((check:{area:string})=>check.area==='sqlite').state,'ok')
    assert.equal(value.checks.find((check:{area:string})=>check.area==='models').state,'not_checked')
    assert.ok(!text.includes(pending) && !text.includes('private fixture') && !text.includes(token))
    assert.equal(network,0)
  }finally{await core.stop();await closeTestServer(server)}
})
