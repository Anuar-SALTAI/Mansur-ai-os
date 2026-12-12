import type { Passage } from '../../shared/knowledge.ts'
import { controlQuestion,standaloneQuestion,type LearningCheckpoint,type LearningEvidenceRef,type LearningLocalCheck,type LearningModule,
  type LearningRun,type LearningSynthesis,type LessonEvidence,type LessonReview } from '../../shared/learning.ts'
import { readStructured,StructuredError } from '../agents/schema.ts'
import { CoreError } from '../errors.ts'
import { exactExcerpt,uniqueBy } from '../providers/evidence.ts'
import { learningKeys,synthesisFormat } from './professional-schema.ts'
import { verifyCitation } from './structure.ts'

export const synthesisChars=72_000
const statuses=['missing','partial','supported','conflict'] as const
const links=['condition','exception','consequence','conflict'] as const
const normalized=(text:string)=>text.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase()
type Draft=ReturnType<typeof readStructured<ReturnType<typeof synthesisFormat>>>

export function passedLessonReview(review:LessonReview) {
  return review.supported && review.entireList && review.conditions && review.exceptions && review.conclusion
}

export function controlQuestions(run:LearningRun,index:number) {
  const objective=run.plan.objectives[index]
  const base=run.plan.legislation ? objective.aspects : [controlQuestion(run.plan.locale,objective.title)]
  const oldFragments=new Set(objective.aspects.map(normalized))
  const saved=run.progress?.questions?.[index] ?? run.modules[index]?.review.aspects.map(({question})=>question) ?? []
  const questions=[...new Map([...base,...saved.filter((text)=>!oldFragments.has(normalized(text)))]
    .filter(standaloneQuestion).map((text)=>[normalized(text),text.trim()])).values()]
  return questions.length ? questions.slice(0,4) : [controlQuestion(run.plan.locale,objective.title)]
}

const evidencePassages=(unit:LessonEvidence)=>[...new Set(unit.quote.segments?.map(({passage})=>passage) ?? [unit.quote.passage])]
const sameNumbers=(left:number[],right:number[])=>left.length===right.length && left.every((id,i)=>id===right[i])

export function reviewedModule(module:LearningModule,reviewer:NonNullable<LearningModule['professional']>['reviewer'],batches:LearningCheckpoint[]) {
  const units=new Map(module.evidence?.map((unit)=>[unit.id,unit]))
  for(const batch of batches)for(const {id,numbers} of batch.passages){
    const unit=units.get(id)
    if(!unit || !sameNumbers(numbers,evidencePassages(unit)))throw new CoreError('conflict')
  }
  return {...module,professional:{reviewer,explanations:batches.flatMap(({explanations})=>explanations),
    exercises:batches.map(({exercise})=>exercise),review:batches.flatMap(({review})=>review),
    batches:batches.map(({passages,practice,questions})=>({units:passages.map(({id})=>id),practice,questions}))}} satisfies LearningModule
}

export function readyForSynthesis(module:LearningModule) {
  const units=module.evidence?.filter(({complete})=>complete) ?? []
  const stored=module.professional
  const ids=new Set(units.map(({id})=>id))
  const exact=(values:number[])=>values.length===ids.size && new Set(values).size===ids.size && values.every((id)=>ids.has(id))
  return Boolean(stored && units.length && stored.exercises.length &&
    exact(stored.explanations.map(({evidence})=>evidence)) && exact(stored.review.map(({id})=>id)) &&
    stored.exercises.every(({evidence})=>evidence.length && new Set(evidence).size===evidence.length && evidence.every((id)=>ids.has(id))) &&
    (!stored.batches || stored.batches.length===stored.exercises.length && exact(stored.batches.flatMap(({units})=>units)) &&
      stored.batches.every((batch,i)=>stored.exercises[i].evidence.every((id)=>batch.units.includes(id)))))
}

export function localSynthesisCheck(module:LearningModule,number:number,read:(number:number)=>Passage|undefined,
  questions:string[],mayReview:boolean,hasReusableBatches=false):LearningLocalCheck {
  const evidence=module.evidence ?? []
  const verified=evidence.filter(({quote})=>verifyCitation(quote,read))
  const validIds=new Map(verified.filter(({complete})=>complete).map((unit)=>[unit.id,evidencePassages(unit)]))
  const passages=new Set(verified.flatMap(evidencePassages))
  return {module:number,title:module.title,indexed:evidence.length,verified:verified.length,reviewed:module.professional?.review.length ?? 0,
    canReview:mayReview && evidence.length===verified.length && (readyForSynthesis(module) || hasReusableBatches),
    questions:[...new Set([...module.review.aspects.map(({question})=>question),...questions])].map((text)=>({
      text,fragment:!questions.includes(text) && !standaloneQuestion(text),
      passages:module.review.aspects.find(({question})=>question===text)?.passages.filter((number)=>passages.has(number)) ?? [],
    })),
    exercises:module.professional?.exercises.map(({evidence},i)=>({number:i+1,
      passages:[...new Set(evidence.flatMap((id)=>validIds.get(id) ?? []))],
      unlinked:!evidence.length || evidence.some((id)=>!validIds.has(id)),
    })) ?? []}
}

export function synthesisInput(module:LearningModule,questions:string[]) {
  if(!readyForSynthesis(module))throw new CoreError('conflict')
  const stored=module.professional!
  const data={goal:module.title,structureComplete:module.structureComplete===true,
    questions:Object.fromEntries(questions.map((question,i)=>[learningKeys.question(i+1),question])),
    evidence:(module.evidence ?? []).map(({id,quote,listItems,complete})=>{
      let offset=0
      const parts=(quote.segments ?? [{quote:quote.quote}]).map(({quote:text},index)=>{
        const start=offset
        offset+=text.length+1
        return {part:index+1,start,end:offset-1}
      })
      return {id,text:quote.quote,listItems,complete,parts}
    }),
    explanations:stored.explanations,checks:stored.review,
    batches:stored.batches?.map(({units,practice})=>({units,practice})),
    exercises:Object.fromEntries(stored.exercises.map((exercise,i)=>[learningKeys.exercise(i+1),exercise]))}
  if(JSON.stringify(data).length>synthesisChars-100)throw new CoreError('body_limit')
  return data
}

function references(refs:Draft['connections'][number]['refs'],units:Map<number,LessonEvidence>,path:string):LearningEvidenceRef[] {
  const anchored=refs.map((ref,index)=>{
    const {id}=ref
    const unit=units.get(id)
    if(!unit)throw new StructuredError({path:path+'['+index+'].id',reason:'value',expected:{type:'known evidence identifier'}})
    if('part' in ref){
      const part=unit.quote.segments?.[ref.part-1] ?? (!unit.quote.segments && ref.part===1 ? unit.quote : undefined)
      if(!part || part.quote.trim().length<10)throw new StructuredError({path:path+'['+index+'].part',reason:'value',
        expected:{type:'known evidence part'},received:{type:'integer'}})
      return {id,quote:part.quote,passages:[part.passage]}
    }
    const excerpt=exactExcerpt(unit.quote.quote,ref.quote,10)
    if(!excerpt)throw new StructuredError({path:path+'['+index+']',reason:'value',
      expected:{type:'exact source excerpt'},received:{type:'string',size:ref.quote.length}})
    let offset=0
    const passages=unit.quote.segments?.flatMap(({quote:text,passage})=>{
      const position=offset
      offset+=text.length+1
      return position<excerpt.end && offset-1>excerpt.start ? [passage] : []
    }) ?? [unit.quote.passage]
    return {id,quote:excerpt.text,passages:[...new Set(passages)]}
  })
  return uniqueBy(anchored,({id,quote,passages})=>JSON.stringify([id,quote,passages]))
}

export function applySynthesis(module:LearningModule,questions:string[],draft:Draft):LearningModule {
  const stored=module.professional!
  const units=new Map((module.evidence ?? []).map((unit)=>[unit.id,unit]))
  const confirmed=new Set(stored.review.filter(passedLessonReview).map(({id})=>id))
  const finding=(item:Draft['exercises'][string],path:string,practice=true)=>{
    const refs=references(item.refs,units,path+'.refs')
    const status=statuses[item.status]
    if((status==='supported' || status==='conflict') && !refs.length)
      throw new StructuredError({path:path+'.refs',reason:'count',expected:{type:'array',min:1},received:{type:'array',size:0}})
    if(status!=='supported' && !item.reason.trim())throw new StructuredError({path:path+'.reason',reason:'length',
      expected:{type:'string',min:1},received:{type:'string',size:0}})
    if(status==='supported' && (!practice || refs.some(({id})=>!confirmed.has(id))))
      return {status:'partial' as const,refs,reason:'',blockedByBatch:true as const}
    return {status,reason:item.reason,refs}
  }
  let incompleteConnection=false
  const synthesis:LearningSynthesis={
    questions:questions.map((question,i)=>{
      const key=learningKeys.question(i+1),item=draft.questions[key]
      const result=finding(item,'$.questions.'+key)
      if(result.status==='supported' && !item.answer.trim())throw new StructuredError({path:'$.questions.'+key+'.answer',reason:'length',
        expected:{type:'string',min:1},received:{type:'string',size:0}})
      return {question,answer:result.status==='supported' ? item.answer : '',...result}
    }),
    exercises:stored.exercises.map((_,i)=>{
      const key=learningKeys.exercise(i+1)
      return {number:i+1,...finding(draft.exercises[key],'$.exercises.'+key,stored.batches?.[i]?.practice)}
    }),
    connections:draft.connections.flatMap(({kind,text,refs},i)=>{
      const anchored=references(refs,units,'$.connections['+i+'].refs')
      if(new Set(anchored.map(({id})=>id)).size<2){
        incompleteConnection=true
        return []
      }
      return kind===3 || anchored.every(({id})=>confirmed.has(id)) ? [{kind:links[kind],text,refs:anchored}] : []
    }),
  }
  if(incompleteConnection)synthesis.unlinkedConnections=true
  const aspects=synthesis.questions.map(({question,status,refs})=>({question,status:status==='supported' ? 'supported' as const : 'missing' as const,
    passages:[...new Set(refs.flatMap(({passages})=>passages))]}))
  const pass=module.structureComplete && module.review.citations==='matched' && stored.review.length && stored.review.every(passedLessonReview)
    && synthesis.questions.every(({status})=>status==='supported') && synthesis.exercises.every(({status})=>status==='supported')
    && !incompleteConnection && !synthesis.connections.some(({kind})=>kind==='conflict')
  return {...module,controls:questions,professional:{...stored,synthesis},review:{...module.review,aspects,coverage:pass ? 'substantive' : 'partial'}}
}
