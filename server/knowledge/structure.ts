import type { DocumentInfo, Passage } from '../../shared/knowledge.ts'
import type { LearningCitation, LessonEvidence } from '../../shared/learning.ts'
import { classify, isLocatorHeading, meaningfulLines } from './meaning.ts'
import { citation } from './study.ts'

type Segment = NonNullable<LearningCitation['segments']>[number]
type Marker = {label:string;style:string;number?:number;prefix?:string;parts:number[]}
type Line = { part: Passage; text: string; marker?: Marker }
type Level = { last: Marker }
type Unit = { lines: Line[]; items: string[]; levels: Level[]; complete: boolean }

const marker=/^(\d+(?:[-–‑.]\d+)*[.)]|\(\d+(?:[-–‑.]\d+)*\)|\p{L}\)|[•–—-])(?=\s|$)/u
const inline=/(?<=[;:])\s+(?=(?:\d+(?:[-–‑.]\d+)*\)|\(\d+(?:[-–‑.]\d+)*\)|\p{L}\))\s+)/u
const closed=/[.!?…][»”"')\]]*$/u
const itemEnd=/[.;!?…][»”"')\]]*$/u
const opensList=/:[»”"')\]]*$|(?:следующи[хем] (?:способам[ии]?|правилам|условиям|требованиям|пунктам|случаях)|(?:following items|following conditions)|мынадай (?:тәсілдер|талаптар|шарттар))\s*[.]?$/iu
const joinable=(left: Passage,right: Passage)=>(right.number===left.number || right.number===left.number+1)
  && left.heading===right.heading && (left.page===right.page || left.page!==undefined && right.page===left.page+1)

function readMarker(text:string): Marker | undefined {
  const label=marker.exec(text)?.[1]
  if(!label)return
  const number=/^\(?(\d+(?:[-–‑.]\d+)*)([.)])$/u.exec(label)
  if(number){
    const path=number[1].replace(/[–‑]/gu,'-')
    const parts=path.split('.').map((part)=>Number(part.split('-')[0]))
    return {label,style:number[2],number:parts.at(-1),prefix:path.split('.').slice(0,-1).join('.'),parts}
  }
  if(/^\p{L}\)$/u.test(label))return {label,style:'letter',parts:[]}
  return {label,style:'bullet',parts:[]}
}

const alphabets=['abcdefghijklmnopqrstuvwxyz','абвгдежзийклмнопрстуфхцчшщыэюя','аәбвгғдежзийкқлмнңоөпрстуұүфхһцчшщыіэюя']
const letter=(marker:Marker)=>marker.label.slice(0,-1).toLowerCase()
const first=(marker:Marker)=>marker.number===1 || marker.style==='letter' && /^[aа]$/u.test(letter(marker))
const sameLevel=(left:Marker,right:Marker)=>left.style===right.style && left.prefix===right.prefix
const insertion=(label:string)=>Number(/[-–‑](\d+)[.)]$/u.exec(label)?.[1] ?? 0)
const follows=(prev:Marker,next:Marker)=>next.number===undefined ? prev.style==='bullet' ||
  alphabets.some((alphabet)=>alphabet.includes(letter(prev)+letter(next))) :
  next.number===(prev.number ?? 0)+1 && !insertion(next.label) ||
  next.number===prev.number && insertion(next.label)>0 && insertion(next.label)===insertion(prev.label)+1
const explicitChild=(parent:Marker | undefined,child:Marker)=>Boolean(parent?.parts.length &&
  child.parts.length===parent.parts.length+1 && parent.parts.every((number,index)=>child.parts[index]===number))

function appendItem(unit:Unit,current:Line,last:Line) {
  const next=current.marker!
  const top=unit.levels.at(-1)
  const open=opensList.test(last.text)
  const parent=last.marker ?? unit.lines.findLast((line)=>line.marker)?.marker
  const start=explicitChild(parent,next) || open && (!top || !sameLevel(top.last,next) || first(next))
  if(!start && !top)return false
  if(!start && next.style==='.' && !unit.levels.some(({last})=>sameLevel(last,next)))return false
  if(start){
    unit.levels.push({last:next})
    if(next.style!=='bullet' && (!first(next) || insertion(next.label)))unit.complete=false
  } else {
    if(open || !itemEnd.test(last.text))unit.complete=false
    const matches=unit.levels.map(({last},index)=>sameLevel(last,next) && follows(last,next) ? index : -1).filter((index)=>index>=0)
    if(matches.length){
      // A full stop can close an inner list while a semicolon carries it on.
      const target=(closed.test(last.text) ? matches[0] : matches.at(-1))!
      unit.levels.length=target+1
      unit.levels[target].last=next
    } else {
      unit.complete=false
      top!.last=next
    }
  }
  unit.items.push(next.label)
  unit.lines.push(current)
  return true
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
      const current: Line={part,text,marker:readMarker(text)}
      const last=unit?.lines.at(-1)
      const adjacent=last && joinable(last.part,part)
      if(unit && adjacent && last && current.marker && appendItem(unit,current,last))continue
      if(unit && adjacent && last && !current.marker && !closed.test(last.text) && !opensList.test(last.text) &&
        (!itemEnd.test(last.text) || !unit.items.length)){
        unit.lines.push(current)
        continue
      }
      end()
      unit={lines:[current],items:[],levels:[],complete: true}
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
      heading:first.part.heading,page:first.part.page,clause:first.marker?.label,url:segments[0].url,segments}}]
  })
  return {evidence,editorial,notes,verified:evidence.length===units.length}
}

export function verifyCitation(cite: LearningCitation, read: (number: number)=>Passage | undefined) {
  return cite.segments ? Boolean(cite.segments.length && cite.passage===cite.segments[0].passage &&
    cite.quote===cite.segments.map(({quote})=>quote).join('\n') &&
    cite.segments.every(({passage,quote})=>read(passage)?.text.includes(quote))) :
    Boolean(read(cite.passage)?.text.includes(cite.quote))
}
