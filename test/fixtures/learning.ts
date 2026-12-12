import assert from 'node:assert/strict'
import type { MeteredProvider,ModelRequest,RequestAccounting } from '../../server/providers/model.ts'

export const learningOrigin='https://www.gov.kz/org/sko-airtau/documents/details/1054048?lang=ru'
export const finalRule='обе стороны подписывают акт после завершения проверки, если контрольный экземпляр прошёл измерение.'
const continued='1. Договор заключается в учебном сценарии путём подписания комплекта документов. '+
  Array.from({length:15},(_,i)=>'Условие '+(i+1)+': сторона проверяет комплект и записывает результат измерения на контрольной шкале.').join(' ')+
  ' В конце процедуры '+finalRule
export const learningFixture='<title>Синтетический учебный документ №106-VIII</title>'+
  '<meta name="datePublished" content="2024-07-01"><meta name="dateModified" content="2026-05-12">'+
  '<meta name="legislationDateEntryIntoForce" content="2026-05-15"><main>'+
  '<h2 id="law7">Статья 7. Ограничения участия</h2>'+
  '<p>1. Участник не вправе участвовать, когда действует одно из обстоятельств:</p>'+
  '<p>1) он составил учебную спецификацию;</p><p>2) он является проверяющим карточки;</p>'+
  '<p>3) он связан с составителем контрольного листа.</p>'+
  '<p>2. Ограничение не распространяется на исключение при утверждённом упражнении.</p>'+
  '<h2 id="law10">Статья 10. Способы государственных закупок</h2>'+
  '<p>1. В макете перечислены способы:</p><p>1) учебный конкурс;</p><p>2) учебный аукцион;</p>'+
  '<p>3) учебный запрос цен;</p><p>4) учебный каталог.</p>'+
  '<p>2. Заказчик выбирает и применяет способ после проверки условий карточки.</p>'+
  '<h2 id="law11">Статья 11. Квалификационные требования</h2>'+
  '<p>1. Установлены следующие квалификационные требования:</p>'+
  '<p>1) наличие учебного сертификата;</p><p>2) подтверждённый опыт упражнения;</p><p>3) наличие учебной шкалы.</p>'+
  '<p>2. Соответствие требованиям подтверждается предъявлением учебной справки.</p>'+
  '<p>Сноска. Статья 11 изложена в редакции условного закона.</p>'+
  '<h2 id="law17">Статья 17. Заключение и исполнение договора</h2><p>'+continued+'</p>'+
  '<p>2. Исполнение договора проверяется при приёмке учебных результатов.</p></main>'

type Evidence={id:number;key:string;text:string;listItems:string[]}
type Input={source:Evidence[];questions:{id:string}[];objectives:{id:string}[];supplement?:Evidence[]}
type FinalInput={evidence:(Evidence & {complete:boolean})[];questions:Record<string,string>;exercises:Record<string,{evidence:number[]}>}
export class LessonModel implements MeteredProvider {
  readonly calls: {name:string;input:Input}[]=[]
  counts=0
  omit=false
  malformed=false
  unknown=false
  incomplete=false
  gap=false
  hold=false
  oversized=false
  rewrite?: (name:string,json:string,input:Input)=>string

  async countInput(_request:ModelRequest,onId?: (id:string)=>void) {
    this.counts++
    onId?.('req_count_'+this.counts)
    return this.oversized ? 100_000 : 200
  }

  async *stream(request: ModelRequest,accounting?: RequestAccounting) {
    const name=request.structured?.name
    assert.ok(name && accounting)
    const input=JSON.parse(request.messages[0].content) as Input
    this.calls.push({name,input})
    accounting.onRequestId('req_fixture_'+this.calls.length)
    if(this.hold)await new Promise<void>((_resolve,reject)=>request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true}))
    if(this.unknown)throw new Error('synthetic transport interruption')
    accounting.onUsage({input:200,output:55,cached:0,cacheWrite30m:0,cacheWrite12h:0,reasoning:0})
    accounting.onCompletion?.(this.incomplete ? {state:'incomplete',reason:'max_output_tokens'} : {state:'completed'})
    if(this.malformed){yield '{';return}
    if(this.incomplete){yield '{}';return}
    const payload=JSON.stringify(learningResponse(name,input,this.omit,this.gap))
    yield this.rewrite ? this.rewrite(name,payload,input) : payload
  }
}

export function learningResponse(name:string,input:Input,omit=false,gap=false) {
  if(name==='mansur_learning_plan_v2')return {
    objectives:Object.fromEntries(input.objectives.map(({id})=>[id,['Какое решение проверяют на учебном примере?']])),
  }
  if(name==='mansur_learning_research_v2')return {
    explanations:Object.fromEntries(input.source.map(({key,listItems})=>[key,{
      interpretation:'В учебном материале оператор определяется по указанной норме.',conditions:'Проверяется учебная карточка.',
      exceptions:'Только условия, приведённые в источнике.',consequences:'Результат фиксируется в учебном протоколе.',
      items:listItems.map((item,index)=>omit && index===listItems.length-1 ? '' : item+' Учебное пояснение '+(index+1)),
    }])),
    exercise:{scenario:'В учебной компании «Макет» оператор сверяет результат измерения с карточкой.',
      question:'Какой документ оператор сверяет до приёмки?',answer:'До приёмки оператор работает с контрольной карточкой из сценария.',
      evidence:[input.source[0].id]},
  }
  if(name==='mansur_learning_synthesis_v2'){
    const final=input as unknown as FinalInput
    const eligible=final.evidence.filter(({complete})=>complete)
    const quote=(id:number)=>({id,quote:eligible.find((unit)=>unit.id===id)!.text.slice(0,90).trim()})
    const refs=[...new Set([eligible[0].id,eligible.at(-1)!.id])].map(quote)
    return {questions:Object.fromEntries(Object.keys(final.questions).map((key)=>[key,{status:2,reason:'',refs,
      answer:'Проверенный учебный ответ опирается на перечисленные условия.'}])),
      exercises:Object.fromEntries(Object.entries(final.exercises).map(([key,item])=>[key,{status:2,reason:'',refs:item.evidence.map(quote)}])),
      connections:[]}
  }
  assert.equal(name,'mansur_learning_review_v2')
  return {findings:Object.fromEntries(input.source.map(({key,listItems},index)=>[key,{
    supported:true,items:listItems.map(()=>true),conditions:true,exceptions:true,conclusion:true,reason:'',
    needsContext:gap && !input.supplement?.length && index===input.source.length-1,
  }])),questions:Object.fromEntries(input.questions.map(({id})=>[id,true])),practice:true}
}
