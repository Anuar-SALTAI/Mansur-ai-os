import { randomUUID } from 'node:crypto'
import { documentByteLimit,documentPageLimit,documentTextLimit,type ReadProblem } from '../../shared/knowledge.ts'
import { DocumentError } from '../errors.ts'
import type { DocxReader,DocxText,HtmlRenderer,PdfReader,PdfText } from './extract.ts'

function problem(value: unknown): ReadProblem {
  return value === 'size' || value === 'timeout' || value === 'blocked' || value === 'format' || value === 'render_unavailable' ? value : 'text'
}

function rpc(mode: 'pdf' | 'docx' | 'render',bytes: Buffer,signal: AbortSignal): Promise<unknown> {
  if (!process.send || !process.connected) return Promise.reject(new DocumentError(mode==='render' ? 'render_unavailable' : 'format'))
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted()
    const id=randomUUID()
    const dispose=()=>{
      clearTimeout(timer)
      process.off('message',receive)
      process.off('disconnect',disconnect)
      signal.removeEventListener('abort',cancel)
    }
    const fail=(error: unknown)=>{dispose();reject(error)}
    const stop=()=>{if(process.connected)process.send?.({pdf:'cancel',id},()=>{})}
    const cancel=()=>{stop();fail(signal.reason)}
    const disconnect=()=>fail(new DocumentError('blocked'))
    const receive=(value: unknown)=>{
      if(!value || typeof value!=='object')return
      const reply=value as {id?: string;pdf?: string;data?: {problem?: unknown};problem?: unknown}
      if(reply.id!==id || reply.pdf!=='result')return
      if(!reply.data || reply.data.problem){fail(new DocumentError(problem(reply.data?.problem ?? reply.problem)));return}
      dispose()
      resolve(reply.data)
    }
    const timer=setTimeout(()=>{stop();fail(new DocumentError('timeout'))},mode==='render' ? 10_500 : 8500)
    process.on('message',receive)
    process.once('disconnect',disconnect)
    signal.addEventListener('abort',cancel,{once:true})
    if(signal.aborted)cancel()
    else if(process.connected)process.send?.({pdf:'read',mode,id,base64:bytes.toString('base64')},(error)=>{if(error)disconnect()})
    else disconnect()
  })
}

const validLinks=(value: unknown)=>
  Array.isArray(value) && value.length<=8 && value.every((url)=>typeof url==='string' && url.length<=1000)
const validTitle=(title: unknown)=>title===undefined || typeof title==='string' && title.length<=180

export function connectedPdf(): PdfReader | undefined {
  if(!process.send || !process.connected)return
  return async (bytes,signal)=>{
    const data=await rpc('pdf',bytes,signal) as PdfText
    if(!Array.isArray(data.pages) || data.pages.length>documentPageLimit ||
      data.pages.some((page)=>typeof page!=='string') || data.pages.reduce((sum,page)=>sum+page.length,0)>documentTextLimit ||
      typeof data.partial!=='boolean' || !validTitle(data.title) ||
      data.links!==undefined && (!Array.isArray(data.links) || data.links.length!==data.pages.length || !data.links.every(validLinks)))
      throw new DocumentError('text')
    return data
  }
}

export function connectedDocx(): DocxReader | undefined {
  if(!process.send || !process.connected)return
  return async (bytes,signal)=>{
    const data=await rpc('docx',bytes,signal) as DocxText
    if(!Array.isArray(data.paragraphs) || data.paragraphs.length>4000 || !validTitle(data.title) ||
      typeof data.partial!=='boolean' || data.paragraphs.some((part)=>!part || typeof part.text!=='string' ||
        part.links!==undefined && !validLinks(part.links) || part.anchor!==undefined && (typeof part.anchor!=='string' || part.anchor.length>128) ||
        part.page!==undefined && (!Number.isInteger(part.page) || part.page<1)) ||
      data.paragraphs.reduce((sum,part)=>sum+part.text.length,0)>documentTextLimit)
      throw new DocumentError('text')
    return data
  }
}

export const renderHtml: HtmlRenderer = async (html,signal)=>{
  const value=await rpc('render',Buffer.from(html,'utf8'),signal) as {html?: unknown}
  if(typeof value.html!=='string' || Buffer.byteLength(value.html)>documentByteLimit)throw new DocumentError('size')
  return value.html
}
