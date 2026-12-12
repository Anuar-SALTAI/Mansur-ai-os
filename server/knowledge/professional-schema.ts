import type { LessonEvidence } from '../../shared/learning.ts'
import { array,flag,object,string,type Schema } from '../agents/schema.ts'

const unit=(id:number)=>'u'+id
const objective=(id:number)=>'o'+id
const question=(id:number)=>'q'+id
const exercise=(id:number)=>'e'+id
const keyed=<S extends Schema>(ids: number[],key:(id:number)=>string,element:S)=>object(
  Object.fromEntries(ids.map((id)=>[key(id),element] as const)))

export const learningKeys={unit,objective,question,exercise}

export const planFormat=(ids: number[])=>object({objectives:keyed(ids,objective,array(string(160,5),2))})

export const researchFormat=(units: LessonEvidence[])=>object({
  explanations:object(Object.fromEntries(units.map(({id,listItems:{length}})=>[unit(id),object({
    interpretation:string(420,10),conditions:string(260),exceptions:string(260),consequences:string(260),
    items:array({anyOf:[string(160,3),string(0)]},length,length),
  })]))),
  exercise:object({scenario:string(520,20),question:string(280,10),answer:string(650,20),
    evidence:array({type:'integer',enum:units.map(({id})=>id)} as const,8,1)}),
})

export const reviewFormat=(units: LessonEvidence[],questions: number[])=>object({
  findings:object(Object.fromEntries(units.map(({id,listItems:{length}})=>[unit(id),object({
    supported:flag,items:array(flag,length,length),conditions:flag,exceptions:flag,conclusion:flag,reason:string(210),needsContext:flag,
  })]))),
  questions:keyed(questions,question,flag),practice:flag,
})

export function synthesisFormat(units:LessonEvidence[],questions:number,exercises:number) {
  const id={type:'integer',enum:units.map(({id})=>id)} as const
  const ref={anyOf:[object({id,part:{type:'integer',minimum:1,
    maximum:Math.max(1,...units.map(({quote})=>quote.segments?.length ?? 1))}}),object({id,quote:string(260,10)})]}
  const status={type:'integer',enum:[0,1,2,3]} as const
  const finding={status,reason:string(350),refs:array(ref,8)}
  const keys=(length:number)=>Array.from({length},(_,i)=>i+1)
  return object({
    questions:keyed(keys(questions),question,object({...finding,answer:string(600)})),
    exercises:keyed(keys(exercises),exercise,object(finding)),
    connections:array(object({kind:status,text:string(350,10),refs:array(ref,8,2)}),8),
  })
}
