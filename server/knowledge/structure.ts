import type { DocumentInfo, Passage } from '../../shared/knowledge.ts'
import type { LearningCitation, LessonEvidence } from '../../shared/learning.ts'
import { classify, isLocatorHeading, meaningfulLines } from './meaning.ts'
import { citation } from './study.ts'

type Segment = NonNullable<LearningCitation['segments']>[number]
type Line = { part: Passage; text: string; marker?: string }
type Unit = { lines: Line[]; items: string[]; complete: boolean; sequence: number }

const marker = /^(\d+(?:[.-]\d+)*[.)]|\(\d+\)|\p{L}\)|[•–—])(?=\s|$)/u
const inline = /(?<=[;:])\s+(?=(?:\d+\)|\(\d+\)|\p{L}\))\s+)/u
const closed = /[.!?…][»”"')\]]*$/u
const itemEnd = /[.;!?…][»”"')\]]*$/u
const opensList = /:[»”"')\]]*$|(?:следующи[хем] (?:способам[ии]?|правилам|условиям|требованиям|пунктам|случаях)|(?:following items|following conditions)|мынадай (?:тәсілдер|талаптар|шарттар))\s*[.]?$/iu
const joinable = (left: Passage,right: Passage) => (right.number===left.number || right.number===left.number+1)
  && left.heading===right.heading && (left.page===right.page || left.page!==undefined && right.page===left.page+1)

function itemNumber(value: string) {
  const match=/^(?:\((\d+)\)|(\d+)\))$/u.exec(value)
  return match ? Number(match[1] ?? match[2]) : undefined
}

export function reconstruct(source: DocumentInfo, passages: Passage[], confirm: (number: number)=>Passage | undefined) {
  const units: Unit[] = []
  let unit: Unit | undefined
  let editorial=0,notes=0
  const end = () => {
    if(!unit)return
    const last=unit.lines.at(-1)!
    unit.complete &&= closed.test(last.text) && !opensList.test(last.text)
    units.push(unit)
    unit=undefined
  }
  for(const part of passages){
    for(const text of meaningfulLines(part.text).flatMap((line)=>line.split(inline))){
      const kind=classify(text)
      if(kind==='editorial'){editorial++;end();continue}
      if(kind==='note'){notes++;end();continue}
      if(text===part.heading || isLocatorHeading(text) || /^#{1,6}\s/u.test(text)){end();continue}
      const current: Line={part,text,marker:marker.exec(text)?.[1]}
      const last=unit?.lines.at(-1)
      const adjacent=last && joinable(last.part,part)
      const number=current.marker ? itemNumber(current.marker) : undefined
      if(unit && adjacent && last && current.marker &&
        (opensList.test(last.text) || unit.items.length>0 && !current.marker.endsWith('.'))){
        if(!opensList.test(last.text) && !itemEnd.test(last.text))unit.complete=false
        if(number!==undefined){
          if(number!==unit.sequence+1)unit.complete=false
          unit.sequence=number
        }
        unit.items.push(current.marker)
        unit.lines.push(current)
        continue
      }
      if(unit && adjacent && last && !current.marker && !closed.test(last.text) && !opensList.test(last.text) &&
        (!itemEnd.test(last.text) || !unit.items.length)){
        unit.lines.push(current)
        continue
      }
      end()
      unit={lines:[current],items:[],complete: true,sequence:0}
    }
  }
  end()
  const originals=new Map<number,Passage|undefined>()
  const evidence=units.flatMap((item,index): LessonEvidence[]=>{
    const first=item.lines[0]
    const segments: Segment[]=[]
    for(const {part,text} of item.lines){
      if(!originals.has(part.number))originals.set(part.number,confirm(part.number))
      const original=originals.get(part.number)
      if(!original?.text.includes(text) || original.heading!==part.heading)return []
      segments.push({passage:part.number,quote:text,page:part.page,url:citation(source,part)})
    }
    const quote=segments.map((segment)=>segment.quote).join('\n')
    const kind=classify(quote)
    const complete=item.complete && quote.length>=24 && !/^\d+(?:\.\d+)*[.)]?$/u.test(quote)
    return [{id:index+1,complete,listItems:item.items,quote:{passage:first.part.number,quote,kind,
      heading:first.part.heading,page:first.part.page,clause:first.marker,url:segments[0].url,segments}}]
  })
  return {evidence,editorial,notes,verified:evidence.length===units.length}
}

export function verifyCitation(cite: LearningCitation, read: (number: number)=>Passage | undefined) {
  return cite.segments ? Boolean(cite.segments.length && cite.passage===cite.segments[0].passage &&
    cite.quote===cite.segments.map(({quote})=>quote).join('\n') &&
    cite.segments.every(({passage,quote})=>read(passage)?.text.includes(quote))) :
    Boolean(read(cite.passage)?.text.includes(cite.quote))
}
