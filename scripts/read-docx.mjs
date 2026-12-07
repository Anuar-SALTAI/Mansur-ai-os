import yauzl from 'yauzl'
import { SaxesParser } from 'saxes'
import { documentByteLimit,documentTextLimit } from '../shared/knowledge.ts'

const wanted = new Map([
  ['word/document.xml',2*1024*1024],['word/numbering.xml',256*1024],['word/styles.xml',256*1024],
  ['word/_rels/document.xml.rels',128*1024],['docProps/core.xml',64*1024],['[Content_Types].xml',64*1024],
])
const word = /\/wordprocessingml\/(?:\d+\/)?main$/u
const attribute = (tag,key) => Object.values(tag.attributes).find((item)=>item.local===key)?.value
const number = (value,fallback) => /^\d{1,6}$/u.test(value ?? '') ? Number(value) : fallback
const rejected = (problem)=>Object.assign(new Error(problem),{problem})

async function parts(data) {
  const zip = await new Promise((resolve,reject)=>yauzl.fromBuffer(data,{lazyEntries:true,validateEntrySizes:true},(error,file)=>error ? reject(error) : resolve(file)))
  const result = new Map()
  try {
    if (zip.entryCount>512) throw rejected('size')
    for await (const entry of zip.eachEntry()) {
      const limit = wanted.get(entry.fileName)
      if (!limit) continue
      if (entry.uncompressedSize>limit || result.has(entry.fileName)) throw rejected('size')
      if (entry.generalPurposeBitFlag & 1) throw rejected('blocked')
      const stream = await new Promise((resolve,reject)=>zip.openReadStream(entry,(error,body)=>error ? reject(error) : resolve(body)))
      const chunks = []
      let bytes = 0
      for await (const chunk of stream) {
        bytes+=chunk.length
        if (bytes>limit) throw rejected('size')
        chunks.push(chunk)
      }
      result.set(entry.fileName,new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,bytes)))
    }
  } finally { zip.close() }
  if (!result.get('word/document.xml') || !result.get('[Content_Types].xml')?.includes('wordprocessingml.document.main+xml')) throw rejected('format')
  return result
}

function parse(xml,{open=()=>{},close=()=>{},text=()=>{}}) {
  if (!xml) return
  const parser = new SaxesParser({xmlns:true})
  let depth = 0
  parser.on('doctype',()=>{throw rejected('format')})
  parser.on('opentag',(tag)=>{if (++depth>128) throw rejected('size');open(tag)})
  parser.on('text',text)
  parser.on('closetag',(tag)=>{close(tag);depth--})
  parser.write(xml).close()
}

function numbering(xml) {
  const formats=new Map(), instances=new Map(), levels=new Map()
  let abstract,inst,level
  parse(xml,{open(tag) {
    if (!word.test(tag.uri)) return
    const val=attribute(tag,'val')
    switch(tag.local) {
      case 'abstractNum': abstract=attribute(tag,'abstractNumId');break
      case 'num': inst=attribute(tag,'numId');break
      case 'lvl': level=number(attribute(tag,'ilvl'),0);levels.set(level,{start:1,type:'decimal',label:'%'+(level+1)+'.'});break
      case 'abstractNumId': if (inst!==undefined) instances.set(inst,val);break
      case 'start': if (levels.has(level)) levels.get(level).start=number(val,1);break
      case 'numFmt': if (levels.has(level)) levels.get(level).type=val;break
      case 'lvlText': if (levels.has(level)) levels.get(level).label=(val ?? '').slice(0,32);break
    }
  },close(tag) {
    if (!word.test(tag.uri)) return
    if (tag.local==='abstractNum') { formats.set(abstract,new Map(levels));levels.clear();abstract=undefined }
    if (tag.local==='num') inst=undefined
    if (tag.local==='lvl') level=undefined
  }})
  const counters=new Map()
  return (id,level)=>{
    const definition=formats.get(instances.get(id))
    const config=definition?.get(level)
    if (!config || !['decimal','bullet'].includes(config.type)) return ''
    if (config.type==='bullet') return '• '
    const values=counters.get(id) ?? new Map()
    const current=(values.get(level) ?? config.start-1)+1
    values.set(level,current)
    for (const n of values.keys()) if (n>level) values.delete(n)
    counters.set(id,values)
    return config.label.replace(/%([1-9])/gu,(_,index)=>{
      const n=Number(index)-1
      return String(values.get(n) ?? definition.get(n)?.start ?? 1)
    })+' '
  }
}

function extract(files) {
  const listNumber=numbering(files.get('word/numbering.xml'))
  const links=new Map(), headings=new Set()
  let style, caption=false, title=''
  parse(files.get('word/_rels/document.xml.rels'),{open(tag) {
    if(tag.local!=='Relationship' || attribute(tag,'TargetMode')!=='External' || !attribute(tag,'Type')?.endsWith('/hyperlink')) return
    const href=attribute(tag,'Target')
    if (href?.length<=1000 && /^https?:\/\//iu.test(href)) links.set(attribute(tag,'Id'),href)
  }})
  parse(files.get('word/styles.xml'),{open(tag){
    if(!word.test(tag.uri)) return
    if(tag.local==='style') style=attribute(tag,'styleId')
    if(tag.local==='outlineLvl' && style && number(attribute(tag,'val'),9)<9) headings.add(style)
    if(tag.local==='name' && style && /^(?:heading|заголовок)\s*[1-9]/iu.test(attribute(tag,'val') ?? '')) headings.add(style)
  },close(tag){if(tag.local==='style')style=undefined}})
  parse(files.get('docProps/core.xml'),{open(tag){if(tag.local==='title')caption=true},
    close(tag){if(tag.local==='title')caption=false},text(value){if(caption)title=(title+value).slice(0,180)}})
  const paragraphs=[]
  let paragraph, inText=false, inDeleted=0, page=1, paged=false, chars=0,partial=false,hasWord=false
  function finish() {
    if(!paragraph) return
    const {text,heading,anchor,urls,p,level,id}=paragraph
    if(text.trim() && !partial) {
      const prefix=id ? listNumber(id,level) : ''
      const pending=prefix+text
      const available=documentTextLimit-chars
      if (available>0 && paragraphs.length<4000) {
        const piece=pending.slice(0,available)
        paragraphs.push({text:piece,heading,anchor,page:p,links:[...new Set(urls)].slice(0,8)})
        chars+=piece.length
      }
      partial=chars>=documentTextLimit || paragraphs.length>=4000
    }
    paragraph=undefined
  }
  parse(files.get('word/document.xml'),{open(tag) {
    if(!word.test(tag.uri))return
    if(tag.local==='document')hasWord=true
    if(tag.local==='del'){inDeleted++;return}
    if(inDeleted)return
    const value=attribute(tag,'val')
    if(tag.local==='p') { finish(); paragraph={text:'',urls:[],p:page,level:0} }
    if(!paragraph)return
    if(tag.local==='t')inText=true
    if(tag.local==='tab')paragraph.text+=' '
    if(tag.local==='pStyle' && (headings.has(value) || /^(?:heading|заголовок)[1-9]/iu.test(value ?? '')))paragraph.heading=true
    if(tag.local==='outlineLvl' && number(value,9)<9)paragraph.heading=true
    if(tag.local==='bookmarkStart')paragraph.anchor=attribute(tag,'name')
    if(tag.local==='numId')paragraph.id=value
    if(tag.local==='ilvl')paragraph.level=number(value,0)
    if(tag.local==='hyperlink') {
      const url=links.get(attribute(tag,'id'))
      if(url && paragraph.urls.length<12)paragraph.urls.push(url)
    }
    if(tag.local==='lastRenderedPageBreak' || tag.local==='br' && attribute(tag,'type')==='page') {
      const rest={...paragraph,text:'',p:page+1,urls:[]}
      finish();paragraph=rest;page++;paged=true
    }
  },close(tag){
    if(!word.test(tag.uri))return
    if(tag.local==='del'){inDeleted--;return}
    if(!inDeleted && tag.local==='p')finish()
    if(tag.local==='t')inText=false
  },text(value){if(!inDeleted && inText && paragraph)paragraph.text+=value}})
  if(!hasWord)throw rejected('format')
  return {paragraphs:paragraphs.map(({page,...item})=>({...item,...(paged && {page})})),pages:paged ? page : undefined,title,partial}
}

async function main() {
  const chunks=[]
  let bytes=0
  for await (const part of process.stdin) {
    bytes+=part.length
    if(bytes>documentByteLimit)throw rejected('size')
    chunks.push(part)
  }
  return extract(await parts(Buffer.concat(chunks,bytes)))
}
const result=await main().catch((error)=>({problem:error.problem ?? 'text'}))
process.stdout.write(JSON.stringify(result))
