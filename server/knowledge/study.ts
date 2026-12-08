import type { DocumentInfo,MaterialDraft,Passage } from '../../shared/knowledge.ts'
import { classify, isLocatorHeading, meaningfulLines, semanticRank } from './meaning.ts'

type Reference = NonNullable<MaterialDraft['study']>['references'][number]

export function citation(document: DocumentInfo,part: Passage) {
  if(!document.url)return
  const url=new URL(document.url)
  if(part.anchor && /^[\p{L}\p{N}_.:-]{1,120}$/u.test(part.anchor))url.hash=part.anchor
  else if(part.page && document.format==='application/pdf')url.hash='page='+part.page
  return url.href
}

function reference(doc: DocumentInfo,part: Passage,rank: (text: string)=>number): Reference | undefined {
  const lines=meaningfulLines(part.text).filter((line)=>line.length>=20 && line!==part.heading &&
    !isLocatorHeading(line) && !['editorial','note'].includes(classify(line)))
  const best=lines.map((text)=>({text,score:rank(text)})).sort((a,b)=>b.score-a.score)[0]?.text
  if (!best) return
  return {number:part.number,heading:part.heading,page:part.page,url:citation(doc,part),quote:best.slice(0,180).trimEnd()}
}

export function studyDocument(document: DocumentInfo,batches: Iterable<Passage[]>,goal: string): MaterialDraft {
  let scanned=0
  const rank=semanticRank(goal)
  const topics=new Map<string,{part: Passage;score: number}>()
  for(const batch of batches)for(const part of batch){
    scanned++
    const topic=part.heading ? (part.anchor ?? '')+'|'+part.heading : part.page ? 'page:'+part.page : 'section:'+Math.floor((part.number-1)/4)
    const selected=reference(document,part,rank)
    if (!selected) continue
    const score=rank(part.heading ?? '')*2+rank(selected.quote)
    const before=topics.get(topic)
    if(!before || before.score<score)topics.set(topic,{part,score})
  }
  const all=[...topics.values()]
  const ranked=all.toSorted((a,b)=>b.score-a.score || a.part.number-b.part.number)
  // Keep orientation and closing sections alongside the best topical matches, even for long documents.
  const chosen=[...new Map([all[0],...ranked.slice(0,8),all.at(-1)].flatMap((item)=>item ? [[item.part.number,item.part] as const] : [])).values()]
    .sort((a,b)=>a.number-b.number)
  const references: Reference[]=[]
  let text=''
  for(const part of chosen){
    const item=reference(document,part,rank)
    if(!item?.quote || !part.text.includes(item.quote))continue
    const fragment=[item.heading?.slice(0,100), '#'+item.number+(item.page ? ' · p. '+item.page : ''),item.quote,item.url].filter(Boolean).join('\n')
    if(text.length+fragment.length+2>3150)continue
    references.push(item)
    text+=(text ? '\n\n' : '')+fragment
  }
  const limited=scanned!==document.sections || references.length<topics.size || document.coverage==='partial' ||
    document.origin!=='publisher' || !document.revised || document.fallback?.edition!=='declared_match' && Boolean(document.fallback)
  return {title:document.title,text,sections:references.map(({number})=>number),
    study:{scanned,topics:topics.size,represented:references.length,review:limited ? 'limited' : 'matched',references}}
}
