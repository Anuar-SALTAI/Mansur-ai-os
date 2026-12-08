import { createHash } from 'node:crypto'
import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { docxMime,documentMimes, documentSectionLimit, documentTextLimit, type DocumentInfo, type Passage } from '../../shared/knowledge.ts'
import { DocumentError } from '../errors.ts'
import { element, excluded, findNodes, isOfficial, plain } from '../internet/sources.ts'
import { publicTarget } from '../internet/transport.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import { classify, isLocatorHeading } from './meaning.ts'

export type PdfText = { pages: string[]; links?: string[][]; partial: boolean; title?: string }
export type PdfReader = (bytes: Buffer, signal: AbortSignal) => Promise<PdfText>
export type DocxText = { paragraphs: {text: string; heading?: boolean; anchor?: string; page?: number; links?: string[]}[]; title?: string; pages?: number; partial: boolean }
export type DocxReader = (bytes: Buffer,signal: AbortSignal) => Promise<DocxText>
export type HtmlRenderer = (html: string,signal: AbortSignal) => Promise<string>
export type IndexedDocument = { info: Omit<DocumentInfo,'id'|'task'>; passages: Passage[]; identityClues?: string[] }
type Line = { text: string; heading?: boolean; page?: number; anchor?: string; links?: Passage['links'] }
const block = /^(?:h[1-6]|p|li|tr|blockquote|pre|br|div|section|dt|dd)$/u
const marker = /^[\p{L}\p{N}_.:-]{1,120}$/u
const challenge = /^(?:access denied|just a moment|attention required|verify (?:that )?you are human|доступ запрещ[её]н|проверка браузера|требуется авторизация|authentication required)(?=$|[^\p{L}])/iu
const needJavascript = /(?:enable|require[sd]?|without)\s+javascript|javascript\s+(?:is\s+)?(?:required|disabled)|(?:включите|требуется)\s+javascript|javascript[\s\p{P}]+қосу/iu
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
  for (const node of findNodes(tree,({tagName})=>tagName==='time')) {
    const key=attr(node,'itemprop')?.toLowerCase(), value=attr(node,'datetime')
    if(key && value && !metadata.has(key))metadata.set(key,value)
  }
  const lookup = (...keys: string[]) => keys.map((key)=>observedDay(metadata.get(key))).find(Boolean)
  const identity=metadata.get('legislationidentifier') ?? metadata.get('documentnumber') ?? metadata.get('citation_document_number') ??
    findNodes(tree,(node)=>/^(?:legislationidentifier|documentnumber)$/iu.test(attr(node,'itemprop') ?? '')).slice(0,4)
      .map((node)=>attr(node,'content') ?? plain(node,160)).find(Boolean)
  const body = findNodes(tree,({ tagName })=>tagName==='body')[0]
  if (findNodes(tree,(node)=>node.tagName==='input' && attr(node,'type')==='password' ||
    node.attrs.some(({name,value})=>name==='oncopy' || name==='onselectstart' || name==='style' && /(?:^|;)\s*(?:-webkit-)?user-select\s*:\s*none/iu.test(value))).length ||
    /(?:noarchive|nosnippet)/iu.test(metadata.get('robots') ?? '') ||
    findNodes(tree,({tagName})=>tagName==='style').some(({childNodes})=>childNodes.some((child)=>'value' in child &&
      /(?:^|[}\s])(?:body|html|\*)\s*\{[^{}]{0,100}\buser-select\s*:\s*none/iu.test(child.value)))) throw new DocumentError('blocked')
  const content = body && findNodes(body,(node)=>node.tagName==='main' || node.tagName==='article' || attr(node,'role')==='main')
    .slice(0,24).find((node)=>plain(node,80).length >= 60)
  const lines = body ? htmlLines(content ?? body,url) : []
  if (lines[0] && challenge.test(lines[0].text)) throw new DocumentError('blocked')
  const scripts = findNodes(tree,({tagName})=>tagName==='script')
  if (scripts.some(({childNodes})=>childNodes.some((child)=>'value' in child &&
    /(?:\.on(?:copy|selectstart)\s*=|addEventListener\s*\(\s*["'](?:copy|selectstart)["'])/iu.test(child.value))) ||
    findNodes(tree,(node)=>/\b(?:g-recaptcha|h-captcha|cf-turnstile)\b/iu.test(attr(node,'class') ?? '')).length) throw new DocumentError('blocked')
  const visible = lines.slice(0,16).map(({text})=>text).join(' ')
  const noscript=findNodes(tree,({tagName})=>tagName==='noscript').slice(0,4).flatMap(({childNodes})=>childNodes.map((node)=>plain(node,240))).join(' ')
  const appRoot=findNodes(tree,(node)=>/^(?:app|root|__next|__nuxt)$/u.test(attr(node,'id') ?? '')).length>0
  if (visible.length<240 && (needJavascript.test(visible+' '+noscript) || scripts.length>0 && appRoot))
    throw new DocumentError('javascript')
  const paged = findNodes(tree,({tagName,attrs})=>(tagName==='link' || tagName==='a') && attrs.some(({name,value})=>name==='rel' && /(?:^|\s)next(?:$|\s)/iu.test(value))).length>0
  return { title,lines,paged,identity, published:lookup('article:published_time','datepublished','citation_publication_date','dcterms.issued'),
    revised:lookup('article:modified_time','datemodified','dcterms.modified'),
    effective:lookup('legislationdateentryintoforce','legislation:effective_date') }
}

function jsonDocument(text: string, url?: string, metadata?: boolean): ReturnType<typeof htmlDocument> & { identity?: string } {
  let parsed: unknown
  try { parsed=JSON.parse(text) } catch { throw new DocumentError('format') }
  if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) throw new DocumentError('format')
  const envelope=parsed as Record<string,unknown>
  const doc=envelope.document && typeof envelope.document==='object' && !Array.isArray(envelope.document) ?
    envelope.document as Record<string,unknown> : envelope
  const string=(value: unknown)=>typeof value==='string' ? value : undefined
  const title=string(doc.title)
  const root=string(doc.text) ?? string(doc.content) ?? string(doc.body)
  const parts=Array.isArray(doc.sections) ? doc.sections : Array.isArray(doc.articles) ? doc.articles : []
  const lines:Line[]=root ? textLines(root) : []
  for (const item of parts.slice(0,documentSectionLimit)) {
    if (!item || typeof item!=='object') continue
    const body=string(item.text) ?? string(item.content) ?? string(item.body)
    if (!body) continue
    const label=string(item.title) ?? string(item.heading)
    const anchor=typeof item.anchor==='string' && marker.test(item.anchor) ? item.anchor : undefined
    if(label)lines.push({text:tidy(label),heading:true,anchor})
    const section=textLines(body)
    const link=linkFor(string(item.url),label ?? 'Source',url)
    if(link && section[0])section[0].links=[link,...section[0].links ?? []]
    lines.push(...section)
  }
  if(!lines.length && !metadata)throw new DocumentError('metadata_only')
  return {title,lines,paged:parts.length>documentSectionLimit || Boolean(doc.nextPage),
    published:observedDay(string(doc.datePublished) ?? string(doc.published)),revised:observedDay(string(doc.dateModified) ?? string(doc.revisionDate) ?? string(doc.revised)),
    effective:observedDay(string(doc.effectiveDate) ?? string(doc.effective)),identity:string(doc.identifier) ?? string(doc.documentNumber)}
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
    const newHeading=classify(line.text)!=='editorial' && (line.heading || isLocatorHeading(line.text) || /^#{1,6}\s/u.test(line.text))
    if (newHeading || current.page !== line.page) {
      flush()
      current = { ...blank(),heading:newHeading ? line.text.slice(0,150) : current.heading,
        anchor:line.anchor, page:line.page }
    }
    let rest = line.text
    while (rest) {
      if (total >= documentTextLimit || passages.length >= documentSectionLimit) { partial=true; break }
      if (current.text.length >= 1100) flush()
      if (passages.length >= documentSectionLimit) { partial=true; break }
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

export async function extractDocument(input: { mime: string; text: string; bytes?: Buffer; url?: string; name?: string;
  browser?: boolean; browserBlocked?: boolean; metadata?: boolean },
  signal: AbortSignal, readPdf?: PdfReader, extras?: {docx?: DocxReader;render?: HtmlRenderer}): Promise<IndexedDocument> {
  const format = documentMimes.find((item)=>item===input.mime)
  if (!format) throw new DocumentError('format')
  let data: ReturnType<typeof htmlDocument>
  let pages: number | undefined
  let incomplete = false
  let identity: string | undefined
  let reader: DocumentInfo['reader'] = input.url ? 'static' : 'file'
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
  } else if (format===docxMime) {
    if(!extras?.docx || !input.bytes || input.bytes.length<4 || input.bytes.readUInt32LE()!==0x04034b50)throw new DocumentError('format')
    const doc=await extras.docx(input.bytes,signal)
    pages=doc.pages
    incomplete=doc.partial
    data={...emptyMetadata,title:doc.title,lines:doc.paragraphs.map(({links,anchor,...item})=>({...item,text:tidy(item.text),
      anchor:anchor && marker.test(anchor) ? anchor : undefined,links:links?.flatMap((url)=>linkFor(url,url,input.url) ?? [])}))}
  } else if (format==='application/json') {
    const result=jsonDocument(input.text,input.url,input.metadata)
    identity=result.identity
    data=result
    reader='api'
  } else if (format === 'text/plain') {
    data = { ...emptyMetadata, lines:textLines(input.text) }
  } else {
    try { data=htmlDocument(input.text,input.url) }
    catch(error) {
      if(!(error instanceof DocumentError) || error.reason!=='javascript' || !input.browser || !input.url)throw error
      if(input.browserBlocked || new URL(input.url).protocol!=='https:')throw new DocumentError('blocked')
      if(!extras?.render)throw new DocumentError('render_unavailable')
      data=htmlDocument(await extras.render(input.text,signal),input.url)
      reader='browser'
      incomplete=true
    }
  }
  signal.throwIfAborted()
  const { passages,partial } = passagesFrom(data.lines)
  if (!input.metadata && !passages.some(({text})=>/[\p{L}\p{N}]/u.test(text))) throw new DocumentError('text')
  const title = tidy(data.title || input.name || (input.url ? new URL(input.url).hostname : 'Document')).slice(0,180)
  try {
    assertNoMemorySecrets(title)
    for (const { text,heading } of passages) assertNoMemorySecrets((heading ?? '')+'\n'+text)
  } catch { throw new DocumentError('blocked') }
  const { published,revised,effective } = data
  const identityClues=[data.title,identity ?? data.identity,...data.lines.slice(0,32).filter(({heading,text},index)=>classify(text)!=='editorial' &&
    (index<6 && heading || /^(?:закон\s+республики|қазақстан\s+республикасының|(?:public\s+)?act\s+(?:no|of)|regulation\s+no|(?:номер документа|құжат нөмірі)\s*[:·])/iu.test(text)))
    .map(({text})=>text.slice(0,220))].flatMap((value)=>value ? [value] : [])
  return { info:{ title, url:input.url, origin:input.url ? isOfficial(input.url) ? 'publisher' : 'public' : 'import',
    format,reader,readAt:Date.now(),published,revised,effective,pages, coverage:partial || incomplete || data.paged ? 'partial' : 'extracted',
    sections:passages.length, fingerprint:createHash('sha256').update(input.bytes ?? input.text).digest('hex') },passages,identityClues }
}

const emptyMetadata = { title:undefined, paged:false, identity:undefined,published:undefined,revised:undefined,effective:undefined }
