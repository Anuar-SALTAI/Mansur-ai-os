import { createHash } from 'node:crypto'
import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { documentMimes, documentSectionLimit, documentTextLimit, type DocumentInfo, type Passage } from '../../shared/knowledge.ts'
import { DocumentError } from '../errors.ts'
import { element, excluded, findNodes, isOfficial, plain } from '../internet/sources.ts'
import { publicTarget } from '../internet/transport.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'

export type PdfText = { pages: string[]; links?: string[][]; partial: boolean; title?: string }
export type PdfReader = (bytes: Buffer, signal: AbortSignal) => Promise<PdfText>
export type IndexedDocument = { info: Omit<DocumentInfo,'id'|'task'>; passages: Passage[] }
type Line = { text: string; heading?: boolean; page?: number; anchor?: string; links?: Passage['links'] }
const block = /^(?:h[1-6]|p|li|tr|blockquote|pre|br|div|section|dt|dd)$/u
const heading = /^(?:(?:статья|глава|раздел|article|chapter|section)\s+\d|\d+[.–-]\s*(?:бап|тарау|бөлім)(?=$|[^\p{L}])|#{1,6}\s)/iu
const marker = /^[\p{L}\p{N}_.:-]{1,120}$/u
const challenge = /^(?:access denied|just a moment|attention required|verify (?:that )?you are human|доступ запрещ[её]н|проверка браузера)\b/iu
const tidy = (value: string) => value.normalize('NFC').replace(/[\p{Cc}\u200B-\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim()
const attr = (node: Tree.Element, name: string) => node.attrs.find((item) => item.name === name)?.value
const blank = () => ({ text:'', links:[] as Passage['links'] })

function linkFor(raw: string | undefined, text: string, base?: string) {
  if (!raw || !text) return
  try {
    const url = new URL(raw,base)
    const fragment = url.hash.slice(1)
    const safe = publicTarget(url.href)
    assertNoMemorySecrets(decodeURIComponent(safe.href))
    if (marker.test(fragment)) safe.hash = fragment
    return { title: text.slice(0,140), url:safe.href }
  } catch { return }
}

function htmlLines(root: Tree.Node, url?: string) {
  const lines: Line[] = []
  const lists = new WeakMap<Tree.Element,{ next: number; step: number }>()
  let line = blank()
  let ordinal: number | undefined
  const flush = (heading?: boolean, anchor?: string) => {
    const text = tidy(line.text)
    if (text) {
      const start = ordinal !== undefined && !/^\d+[.)]\s/u.test(text) ? ordinal + '. ' : ''
      lines.push({ text:start+text,heading,anchor,links:line.links })
      ordinal = undefined
    }
    line = blank()
  }
  const pending: { node: Tree.Node; leave?: true }[] = [{node:root}]
  while (pending.length) {
    const { node,leave } = pending.pop()!
    if (element(node)) {
      const { tagName: tag } = node
      if (excluded.has(tag) || attr(node,'hidden') !== undefined || attr(node,'aria-hidden') === 'true') continue
      const structural = block.test(tag)
      if (leave) {
        const id = attr(node,'id') ?? attr(node,'name')
        flush(/^h[1-6]$/u.test(tag), id && marker.test(id) ? id : undefined)
        if (tag==='li') ordinal = undefined
        continue
      }
      if (structural) {
        flush()
        pending.push({node,leave:true})
      }
      if (tag==='ol') {
        const step = attr(node,'reversed') === undefined ? 1 : -1
        const count = step===1 ? 1 : node.childNodes.filter((child)=>element(child) && child.tagName==='li').length
        lists.set(node,{next:listNumber(attr(node,'start')) ?? count,step})
      }
      if (tag==='li' && node.parentNode && element(node.parentNode)) {
        const list = lists.get(node.parentNode)
        if (list) {
          const number = listNumber(attr(node,'value')) ?? list.next
          list.next = number+list.step
          ordinal = number
        }
      }
      if (tag === 'a' && line.links.length < 12) {
        const link = linkFor(attr(node,'href'),plain(node,140),url)
        if (link) line.links.push(link)
      }
      if (tag === 'td' || tag === 'th') line.text += ' · '
    }
    if ('value' in node) line.text += node.value
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push({node:node.childNodes[i]})
  }
  flush()
  return lines
}

function listNumber(value: string | undefined) {
  return value && /^-?\d{1,8}$/u.test(value) ? Number(value) : undefined
}

function observedDay(value: string | undefined) {
  const day = /^(\d{4}-\d{2}-\d{2})(?:$|T)/u.exec(value ?? '')?.[1]
  if (!day) return
  const millis = Date.parse(day)
  if (Number.isFinite(millis) && new Date(millis).toISOString().slice(0,10) === day) return day
}

function htmlDocument(input: string, url?: string) {
  const tree = parse(input, { scriptingEnabled:false })
  const titleNode = findNodes(tree,(node)=>node.tagName==='title')[0]
  const title = titleNode ? plain(titleNode,180) : undefined
  if (title && challenge.test(title)) throw new DocumentError('blocked')
  const metadata = new Map<string,string>()
  for (const node of findNodes(tree,({tagName})=>tagName==='meta')) {
    const key = attr(node,'property') ?? attr(node,'name') ?? attr(node,'itemprop')
    const value = attr(node,'content')
    if (key && value && !metadata.has(key.toLowerCase())) metadata.set(key.toLowerCase(),value)
  }
  const lookup = (...keys: string[]) => keys.map((key)=>observedDay(metadata.get(key))).find(Boolean)
  const body = findNodes(tree,({ tagName })=>tagName==='body')[0]
  const content = body && findNodes(body,(node)=>node.tagName==='main' || node.tagName==='article' || attr(node,'role')==='main')
    .slice(0,24).find((node)=>plain(node,80).length >= 60)
  const lines = body ? htmlLines(content ?? body,url) : []
  if (!title && lines[0] && challenge.test(lines[0].text)) throw new DocumentError('blocked')
  const paged = findNodes(tree,({tagName,attrs})=>(tagName==='link' || tagName==='a') && attrs.some(({name,value})=>name==='rel' && /(?:^|\s)next(?:$|\s)/iu.test(value))).length>0
  return { title,lines,paged, published:lookup('article:published_time','datepublished','citation_publication_date','dcterms.issued'),
    revised:lookup('article:modified_time','datemodified','dcterms.modified'),
    effective:lookup('legislationdateentryintoforce','legislation:effective_date') }
}

function textLines(text: string, page?: number): Line[] {
  return text.split(/\r?\n/u).map((line)=>({text:tidy(line),page,links:(line.match(/https?:\/\/[^\s<>"']{4,1000}/giu) ?? [])
    .slice(0,8).flatMap((url)=>linkFor(url,url) ?? [])})).filter(({text})=>text)
}

function passagesFrom(lines: Line[]) {
  const passages: Passage[] = []
  let current: Omit<Passage,'number'> = blank()
  let total = 0
  let partial = false
  const flush = () => {
    if (current.text) passages.push({number:passages.length+1,...current})
    current = { ...current, text:'',links:[] }
  }
  for (const line of lines) {
    if (line.heading || heading.test(line.text) || current.page !== line.page) {
      flush()
      current = { ...blank(),heading:line.heading || heading.test(line.text) ? line.text.slice(0,150) : current.heading,
        anchor:line.anchor, page:line.page }
    }
    let rest = line.text
    while (rest) {
      if (total >= documentTextLimit || passages.length >= documentSectionLimit) { partial=true; break }
      if (current.text.length >= 1100) flush()
      const size = Math.min(1300-current.text.length-(current.text ? 1 : 0),documentTextLimit-total)
      const boundary = rest.length > size ? rest.lastIndexOf(' ',size) : -1
      const used = boundary >= size * 0.65 ? boundary : size
      current.text += (current.text ? '\n' : '') + rest.slice(0,used)
      current.links = [...new Map([...current.links,...line.links ?? []].map((link)=>[link.url,link])).values()].slice(0,12)
      total += Math.min(used,rest.length)+1
      rest = rest.slice(used).trimStart()
      if (rest) flush()
    }
    if (partial) break
  }
  flush()
  return { passages,partial }
}

export async function extractDocument(input: { mime: string; text: string; bytes?: Buffer; url?: string; name?: string },
  signal: AbortSignal, readPdf?: PdfReader): Promise<IndexedDocument> {
  const format = documentMimes.find((item)=>item===input.mime)
  if (!format) throw new DocumentError('format')
  let data: ReturnType<typeof htmlDocument>
  let pages: number | undefined
  let incomplete = false
  if (format === 'application/pdf') {
    if (input.bytes?.subarray(0,5).toString('ascii') !== '%PDF-') throw new DocumentError('format')
    if (!readPdf) throw new DocumentError('format')
    const pdf = await readPdf(input.bytes,signal)
    pages = pdf.pages.length
    incomplete = pdf.partial || pdf.pages.some((text)=>!text.trim())
    data = { ...emptyMetadata, title:pdf.title, lines:pdf.pages.flatMap((text,index)=>{
      const lines = textLines(text,index+1)
      if (lines[0] && pdf.links?.[index]) lines[0].links = [...lines[0].links ?? [],...pdf.links[index].flatMap((url)=>linkFor(url,url) ?? [])].slice(0,12)
      return lines
    }) }
  } else if (format === 'text/plain') {
    data = { ...emptyMetadata, lines:textLines(input.text) }
  } else data = htmlDocument(input.text,input.url)
  signal.throwIfAborted()
  const { passages,partial } = passagesFrom(data.lines)
  if (!passages.some(({text})=>/[\p{L}\p{N}]/u.test(text))) throw new DocumentError('text')
  const title = tidy(data.title || input.name || (input.url ? new URL(input.url).hostname : 'Document')).slice(0,180)
  try {
    assertNoMemorySecrets(title)
    for (const { text,heading } of passages) assertNoMemorySecrets((heading ?? '')+'\n'+text)
  } catch { throw new DocumentError('blocked') }
  const { published,revised,effective } = data
  return { info:{ title, url:input.url, origin:input.url ? isOfficial(input.url) ? 'publisher' : 'public' : 'import',
    format,readAt:Date.now(),published,revised,effective,pages, coverage:partial || incomplete || data.paged ? 'partial' : 'extracted',
    sections:passages.length, fingerprint:createHash('sha256').update(input.bytes ?? input.text).digest('hex') },passages }
}

const emptyMetadata = { title:undefined, paged:false, published:undefined,revised:undefined,effective:undefined }
