import type { LessonEvidence } from '../../shared/learning.ts'
import { array,flag,object,string,type Schema } from '../agents/schema.ts'

const unit=(id:number)=>'u'+id
const objective=(id:number)=>'o'+id
const question=(id:number)=>'q'+id
const keyed=<S extends Schema>(ids: number[],key:(id:number)=>string,element:S)=>object(
  Object.fromEntries(ids.map((id)=>[key(id),element] as const)))

export const learningKeys={unit,objective,question}

export const planFormat=(ids: number[])=>object({objectives:keyed(ids,objective,array(string(160,5),2))})

export const researchFormat=(units: LessonEvidence[])=>object({
  explanations:object(Object.fromEntries(units.map(({id,listItems:{length}})=>[unit(id),object({
    interpretation:string(420,10),conditions:string(260),exceptions:string(260),consequences:string(260),
    items:array({anyOf:[string(160,3),string(0)]},length,length),
  })]))),
  exercise:object({scenario:string(520,20),question:string(280,10),answer:string(650,20),
    evidence:array({type:'integer',enum:units.map(({id})=>id)} as const,units.length,1)}),
})

export const reviewFormat=(units: LessonEvidence[],questions: number[])=>object({
  findings:object(Object.fromEntries(units.map(({id,listItems:{length}})=>[unit(id),object({
    supported:flag,items:array(flag,length,length),conditions:flag,exceptions:flag,conclusion:flag,reason:string(210),needsContext:flag,
  })]))),
  questions:keyed(questions,question,flag),practice:flag,
})
