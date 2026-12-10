import type { DocumentInfo, Passage } from '../../shared/knowledge.ts'
import { learningScope, sameLearningScope, type LearningModule, type LearningObjective } from '../../shared/learning.ts'
import type { Locale } from '../../shared/protocol.ts'
import { aspectRanks, classify, isLocatorHeading, semanticRank } from './meaning.ts'
import { reconstruct } from './structure.ts'

const asksForList=/(?:перечисл|перечень|перечня|список|списка|атал(?:ған|ады)|тізім)/iu
const inlineList=/(?::\s*)([^:\n]+(?:,\s+|\s+(?:и|және)\s+)[^:\n]+)$/iu

function auditScope(part: Passage,objective: LearningObjective) {
  if(!objective.scope)return true
  if(part.heading && classify(part.heading)==='editorial')return false
  return part.scopes ? part.scopes.some((scope)=>sameLearningScope(scope,objective.scope)) :
    isLocatorHeading(part.heading ?? '') && sameLearningScope(learningScope(part.heading ?? ''),objective.scope)
}

export function researchLesson(source: DocumentInfo,objective: LearningObjective,locale: Locale,first: Passage[],
  deepen: ()=>Iterable<Passage[]>, confirm: (number: number)=>Passage | undefined): LearningModule {
  const scope=new Map<number,Passage>()
  for(const batch of deepen()){
    for(const part of batch)if(auditScope(part,objective))scope.set(part.number,part)
  }
  const parts=[...scope.values()].toSorted((a,b)=>a.number-b.number)
  const extraScanned=parts.filter(({number})=>!first.some((part)=>part.number===number)).length
  const {evidence,editorial,notes,verified}=reconstruct(source,parts,confirm)
  const rank=semanticRank(objective.title), scores=aspectRanks(objective.aspects)
  const relevant=objective.scope ? evidence :
    evidence.filter(({quote})=>rank(quote.quote)>=3 || scores.some((score)=>score(quote.quote)>=3))
  const references=relevant.filter(({complete})=>complete).map(({quote})=>quote)
  const contiguous=parts.every((part,index)=>!index || part.number===parts[index-1].number+1)
  const complete=verified && (!objective.scope || contiguous) && source.coverage==='extracted' && relevant.every(({complete})=>complete)
  const status=objective.aspects.map((question,index)=>{
    const topic=semanticRank(question)
    // Enumeration questions often share their only subject with a neighbouring
    // question. The complete list and its own lead-in supply the missing signal.
    const matches=asksForList.test(question) && objective.scope
      ? (complete ? relevant.filter((item)=>{
          const lead=item.quote.segments?.[0].quote ?? ''
          return topic(lead.split(':')[0])>=3 && (item.listItems.length>0 || inlineList.test(lead))
        }).map(({quote})=>quote) : [])
      : references.filter(({quote})=>scores[index](quote)>=3)
    const passages=[...new Set(matches.flatMap(({segments})=>segments?.map(({passage})=>passage) ?? []))]
    return {question,status:matches.length ? 'supported' as const : 'missing' as const,passages}
  })
  const coverage=!relevant.length ? 'missing' : objective.scope && complete && status.every(({status})=>status==='supported') ? 'structural' : 'partial'
  const kk=locale==='kk'
  const example=references.find(({kind})=>kind==='exception' || kind==='restriction') ?? references.find(({kind})=>kind==='requirement') ?? references[0]
  const practice=example ? (kk ? 'Осы нақты үзінді бойынша ережені, шарттарды және нәтижені түсіндіріңіз. ' :
    'По этой выдержке объясните правило, его условия и последствия. ')+'['+example.passage+']' : ''
  return {
    title:objective.title,scope:objective.scope,evidence:relevant,structureComplete:complete,
    theory:references.filter(({kind})=>kind==='rule' || kind==='definition'),
    requirements:references.filter(({kind})=>kind==='requirement'),
    restrictions:references.filter(({kind})=>kind==='restriction'),
    exceptions:references.filter(({kind})=>kind==='exception'),
    controls:objective.aspects,example:example?.quote ?? '',practice,
    review:{authenticity:source.origin,citations:references.length ? 'matched' : 'insufficient',
      norms:references.length ? 'grounded' : 'insufficient',coverage,aspects:status,edition:source.fallback?.edition ?? 'unconfirmed',
      scanned:parts.length,extraScanned,editorial,notes},
  }
}

export function moduleCitations(module: LearningModule) {
  return [...module.theory,...module.requirements,...module.restrictions,...module.exceptions]
}

export function materialText(module: LearningModule,locale: Locale,source: DocumentInfo) {
  const kk=locale==='kk'
  const label=kk ? 'Дерекқордағы нұсқа' : 'Снимок источника'
  return label+' · '+source.fingerprint+'\n\n'+module.title+'\n\n'+module.controls.join('\n')
}
