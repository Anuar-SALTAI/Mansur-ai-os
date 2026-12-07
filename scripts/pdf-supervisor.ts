import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { documentByteLimit, type ReadProblem } from '../shared/knowledge.ts'

type Reply = { data?: unknown; problem?: ReadProblem }
type PdfMessage = { pdf?: string; id?: string; base64?: string }

export function supervisePdf(root: string, send: (reply: Reply & {pdf: 'result'; id: string})=>void) {
  let active: { id: string; worker: ChildProcess } | undefined
  function close() { active?.worker.kill() }
  function receive(message: PdfMessage, stopping: boolean) {
    if (!message || typeof message !== 'object' || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(message.id)) return
    const { id,pdf } = message
    if (pdf==='cancel' && active?.id===id) { close(); return }
    if (pdf!=='read') return
    const reply = (value: Reply) => send({pdf:'result',id,...value})
    if (stopping || active) { reply({problem:'blocked'}); return }
    if (typeof message.base64!=='string' || message.base64.length > Math.ceil(documentByteLimit/3)*4) { reply({problem:'size'}); return }
    const data = Buffer.from(message.base64,'base64')
    if (data.length > documentByteLimit || data.subarray(0,5).toString('ascii')!=='%PDF-') { reply({problem:'format'}); return }
    const helper = join(root,'scripts','read-pdf.mjs')
    const args = ['--permission','--max-old-space-size=96','--max-semi-space-size=4',
      ...[helper,join(root,'package.json'),join(root,'node_modules','unpdf'),join(root,'shared','knowledge.ts')].map((path)=>'--allow-fs-read='+path),helper]
    const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>['SYSTEMROOT','WINDIR'].includes(key.toUpperCase())))
    const worker = spawn(process.execPath,args,{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','ignore']})
    active = {id,worker}
    let size = 0
    let limit: ReadProblem | undefined
    const chunks: Buffer[] = []
    const timer = setTimeout(()=>{limit='timeout';worker.kill()},7500)
    worker.stdout.on('data',(part)=>{
      size+=part.length
      if (size>2*1024*1024) {limit='size';worker.kill();return}
      chunks.push(part)
    })
    worker.stdin.on('error',()=>worker.kill())
    worker.on('error',()=>{limit='text'})
    worker.once('close',(code)=>{
      clearTimeout(timer)
      active=undefined
      if (limit || code!==0) {reply({problem:limit ?? 'text'});return}
      try { reply({data:JSON.parse(Buffer.concat(chunks,size).toString('utf8'))}) }
      catch { reply({problem:'text'}) }
    })
    worker.stdin.end(data)
  }
  return { receive,close }
}
