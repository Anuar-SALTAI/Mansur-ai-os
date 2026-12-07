import { randomUUID } from 'node:crypto'
import { documentPageLimit, documentTextLimit, type ReadProblem } from '../../shared/knowledge.ts'
import { DocumentError } from '../errors.ts'
import type { PdfReader, PdfText } from './extract.ts'

function problem(value: unknown): ReadProblem {
  return value === 'size' || value === 'timeout' || value === 'blocked' || value === 'format' ? value : 'text'
}

export function connectedPdf(): PdfReader | undefined {
  if (!process.send || !process.connected) return
  return (bytes,signal) => new Promise<PdfText>((resolve,reject) => {
    signal.throwIfAborted()
    const id = randomUUID()
    const dispose = () => {
      clearTimeout(timer)
      process.off('message',receive)
      process.off('disconnect',disconnect)
      signal.removeEventListener('abort',cancel)
    }
    const fail = (error: unknown) => { dispose(); reject(error) }
    const stop = () => { if (process.connected) process.send?.({pdf:'cancel',id},()=>{}) }
    const cancel = () => { stop(); fail(signal.reason) }
    const disconnect = () => fail(new DocumentError('blocked'))
    const receive = (value: unknown) => {
      if (!value || typeof value!=='object') return
      const result = value as { id: string; pdf: string; data?: PdfText & {problem?: unknown}; problem?: unknown }
      if (result.id!==id || result.pdf!=='result') return
      const data = result.data
      if (!data || !Array.isArray(data.pages) || data.pages.length > documentPageLimit ||
        data.pages.some((page)=>typeof page!=='string') || data.pages.reduce((sum,page)=>sum+page.length,0)>documentTextLimit ||
        typeof data.partial !== 'boolean' || data.title !== undefined && (typeof data.title!=='string' || data.title.length>180) ||
        data.links !== undefined && (!Array.isArray(data.links) || data.links.length!==data.pages.length ||
          data.links.some((links)=>!Array.isArray(links) || links.length>8 || links.some((url)=>typeof url!=='string' || url.length>1000)))) {
        fail(new DocumentError(problem(data?.problem ?? result.problem)))
        return
      }
      dispose()
      resolve(data)
    }
    const timer = setTimeout(()=>{stop(); fail(new DocumentError('timeout'))},8500)
    process.on('message',receive)
    process.once('disconnect',disconnect)
    signal.addEventListener('abort',cancel,{once:true})
    if (signal.aborted) cancel()
    else if (process.connected) process.send?.({pdf:'read',id,base64:bytes.toString('base64')},(error)=>{if(error) disconnect()})
    else disconnect()
  })
}
