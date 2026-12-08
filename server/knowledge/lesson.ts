import type { DocumentInfo, Passage } from '../../shared/knowledge.ts'
import { learningScope, sameLearningScope, type LearningCitation, type LearningModule, type LearningObjective } from '../../shared/learning.ts'
import type { Locale } from '../../shared/protocol.ts'
import { aspectRanks, classify, isLocatorHeading, meaningfulLines, semanticRank } from './meaning.ts'
import { citation } from './study.ts'

type Indexed = { part: Passage; base: number; quote: string; kind: LearningCitation['kind'] }

function pickedQuote(line: string) {
  if(line.length<=300)return line
  const first=/^.{35,299}?[.!?;](?=\s|$)/u.exec(line)?.[0]
  return first ?? line.slice(0,296).replace(/\s+\S*$/u,'')
}
function auditScope(part: Passage,objective: LearningObjective) {
  if(!objective.scope)return true
  if(part.heading && classify(part.heading)==='editorial')return false
  return part.scopes ? part.scopes.some((scope)=>sameLearningScope(scope,objective.scope)) :
    isLocatorHeading(part.heading ?? '') && sameLearningScope(learningScope(part.heading ?? ''),objective.scope)
}

export function researchLesson(source: DocumentInfo,objective: LearningObjective,locale: Locale,first: Passage[],
  deepen: ()=>Iterable<Passage[]>, confirm: (number: number)=>Passage | undefined): LearningModule {
  const rank=semanticRank(objective.title)
  const aspects=aspectRanks(objective.aspects)
  const pool:Indexed[]=[]
  const visited=new Set<number>()
  let extraScanned=0
  let editorial=0
  let notes=0
  const add=(batch: Passage[],extra=false)=>{
    for(const part of batch){
      if(visited.has(part.number) || !auditScope(part,objective))continue
      visited.add(part.number)
      if(extra)extraScanned++
      for(const text of meaningfulLines(part.text)){
        const kind=classify(text)
        if(kind==='editorial'){editorial++;continue}
        if(kind==='note'){notes++;continue}
        if(text===part.heading || isLocatorHeading(text) || text.length<24)continue
        const quote=pickedQuote(text)
        const base=rank(quote)
        if(!objective.scope && !base && !aspects.some((score)=>score(quote)>=3))continue
        pool.push({part,base,quote,kind})
      }
    }
  }
  const bestFor=(scorer: (text: string)=>number)=>pool.filter(({quote})=>scorer(quote)>=3)
    .toSorted((a,b)=>scorer(b.quote)-scorer(a.quote) || b.base-a.base || a.part.number-b.part.number)[0]
  add(first)
  // REVIEWER can request a second, scoped pass over the local index. The pass also looks for exceptions beyond the first hits.
  if(objective.scope || aspects.some((scorer)=>!bestFor(scorer)) || !pool.some(({kind})=>kind==='exception')){
    for(const batch of deepen())add(batch,true)
  }
  const reviewedAspects=aspects.map((scorer)=>bestFor(scorer))
  const ordered=pool.toSorted((a,b)=>b.base-a.base || a.part.number-b.part.number)
  const witnesses=[
    ...reviewedAspects,
    ...(['definition','restriction','exception','requirement'] as const).map((kind)=>ordered.find((item)=>item.kind===kind)),
    ...ordered.slice(0,4),
  ].filter((item): item is Indexed=>Boolean(item))
  const checked=new Map<string,LearningCitation>()
  let valid=0
  for(const item of witnesses){
    const key=item.part.number+'|'+item.quote
    if(checked.has(key))continue
    if(checked.size>=9)break
    const original=confirm(item.part.number)
    if(!original?.text.includes(item.quote) || original.heading!==item.part.heading || !auditScope(item.part,objective))continue
    valid++
    const clause=/^\s*(\d+(?:\.\d+)*[.)])\s+/u.exec(item.quote)?.[1]
    checked.set(key,{passage:item.part.number,kind:item.kind,quote:item.quote,heading:item.part.heading,
      page:item.part.page,clause,url:citation(source,item.part)})
  }
  const references=[...checked.values()]
  const status=objective.aspects.map((question,index)=>{
    const item=reviewedAspects[index]
    const found=item && checked.get(item.part.number+'|'+item.quote)
    return {question,status:found ? 'supported' as const : 'missing' as const,passages:found ? [found.passage] : []}
  })
  const kk=locale==='kk'
  const coverage=!valid ? 'missing' : status.every(({status})=>status==='supported') && source.coverage==='extracted' ? 'substantive' : 'partial'
  const restriction=references.find(({kind})=>kind==='restriction' || kind==='exception')
  const requirement=references.find(({kind})=>kind==='requirement')
  const where=(item: LearningCitation)=>' ['+item.passage+']'
  const example=restriction ? kk
    ? 'Оқу мысалы. Берілген жағдайға шектеу қолданылуы мүмкін. Үзіндіден оны өзгертетін шарттарды көрсетіңіз'+where(restriction)+'.'
    : 'Учебный пример. На рабочий случай может распространяться ограничение. Найдите условия его применимости'+where(restriction)+'.'
    : requirement ? kk
      ? 'Оқу мысалы. Жағдайдың сипаттамасында растайтын құжат жоқ. Қандай талапты және қандай дәлелді тексересіз'+where(requirement)+'?'
      : 'Учебный пример. В описании случая отсутствует подтверждение. Укажите, какое требование и какое доказательство нужно проверить'+where(requirement)+'.'
      : kk ? 'Оқу мысалы. Ұқсас екі жағдайды алыңыз. Әрқайсысына қолданылатын ережені үзіндіге сүйеніп түсіндіріңіз.'
      : 'Учебный пример. Возьмите два похожих случая. По выдержке объясните, какое правило применимо к каждому.'
  return {
    title:objective.title,scope:objective.scope,
    theory:references.filter(({kind})=>kind==='rule' || kind==='definition'),
    requirements:references.filter(({kind})=>kind==='requirement'),
    restrictions:references.filter(({kind})=>kind==='restriction'),
    exceptions:references.filter(({kind})=>kind==='exception'),
    controls:objective.aspects,
    example,
    practice:kk ? 'Үзінділерді талаптарға, шектеулерге және ерекшеліктерге бөліңіз. Жауапсыз қалған сұрақтарды көрсетіңіз.'
      : 'Распределите выдержки по требованиям, ограничениям и исключениям. Отметьте вопросы, для которых сведений недостаточно.',
    review:{authenticity:source.origin,citations:valid ? 'matched' : 'insufficient',norms:valid ? 'grounded' : 'insufficient',coverage,
      aspects:status,edition:source.fallback?.edition ?? 'unconfirmed',scanned:visited.size,extraScanned,editorial,notes},
  }
}

export function moduleCitations(module: LearningModule) {
  return [...module.theory,...module.requirements,...module.restrictions,...module.exceptions]
}

export function materialText(module: LearningModule,locale: Locale,source: DocumentInfo) {
  const kk=locale==='kk'
  const sections = [
    [kk ? 'Негізгі ережелер мен анықтамалар' : 'Теория и определения',module.theory],
    [kk ? 'Талаптар' : 'Требования',module.requirements],
    [kk ? 'Шектеулер' : 'Ограничения',module.restrictions],
    [kk ? 'Ерекшеліктер' : 'Исключения',module.exceptions],
  ] as const
  const end=[
    kk ? 'Дерекқордағы нұсқа · '+source.fingerprint : 'Снимок источника · '+source.fingerprint,
    module.example,
    (kk ? 'Бақылау сұрақтары' : 'Контрольные вопросы')+'\n'+module.controls.join('\n'),
    (kk ? 'Тәжірибелік тапсырма' : 'Практическое задание')+'\n'+module.practice,
  ].join('\n\n')
  let content=''
  for(const [title,items] of sections){
    const text=items.map(({quote,passage,url})=>'['+passage+'] '+quote+(url && url.length<260 ? '\n'+url : '')).join('\n')
    const part=title+'\n'+(text || (kk ? 'Үзінді табылмады.' : 'Выдержка не найдена.'))
    if (content.length+part.length+end.length<3090)content+=part+'\n\n'
    else {
      // Keep every category and the original fragment number when the full references exceed Academy's material cap.
      const first=items[0]
      content+=title+'\n'+(first ? '['+first.passage+'] '+first.quote.slice(0,120) : '—')+'\n\n'
    }
  }
  return (content+end).length<=3200 ? content+end : sections.map(([title,items])=>title+'\n'+
    (items.length ? items.slice(0,2).map(({quote,passage})=>'['+passage+'] '+quote.slice(0,130)).join('\n') : '—')).join('\n\n')+'\n\n'+end
}
