import { spawn, type ChildProcess } from 'node:child_process'
import { isAbsolute,join } from 'node:path'
import { documentByteLimit, type ReadProblem } from '../shared/knowledge.ts'

type Reply = { data?: unknown; problem?: ReadProblem }
type PdfMessage = { pdf?: string; id?: string; base64?: string; mode?: 'pdf' | 'docx' | 'render' }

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
    const mode = message.mode ?? 'pdf'
    if (data.length>documentByteLimit) { reply({problem:'size'}); return }
    if (mode==='pdf' && data.subarray(0,5).toString('ascii')!=='%PDF-' ||
      mode==='docx' && (data.length<4 || data.readUInt32LE(0)!==0x04034b50)) { reply({problem:'format'}); return }
    const browser = process.env.MANSUR_READER_CHROMIUM
    if (mode==='render' && (!browser || !isAbsolute(browser))) { reply({problem:'render_unavailable'}); return }
    if (mode!=='pdf' && mode!=='docx' && mode!=='render') { reply({problem:'format'}); return }
    const script = mode==='render' ? 'render-reader.mjs' : mode==='docx' ? 'read-docx.mjs' : 'read-pdf.mjs'
    const helper = join(root,'scripts',script)
    const modules = mode==='docx' ? ['saxes','xmlchars','yauzl','pend'] : ['unpdf']
    const paths = [helper,join(root,'package.json'),join(root,'shared','knowledge.ts'),...modules.map((name)=>join(root,'node_modules',name))]
    const permissions = mode==='render' ? [] : ['--permission',...paths.map((path)=>'--allow-fs-read='+path)]
    const args = ['--max-old-space-size=96','--max-semi-space-size=4',...permissions,helper]
    const allowed = ['SYSTEMROOT','WINDIR',...(mode==='render' ? ['TEMP','TMP','PATH','MANSUR_READER_CHROMIUM'] : [])]
    const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>allowed.includes(key.toUpperCase())))
    const worker = spawn(process.execPath,args,{cwd:root,env,windowsHide:true,stdio:['pipe','pipe','ignore']})
    active = {id,worker}
    let size = 0
    let limit: ReadProblem | undefined
    const chunks: Buffer[] = []
    const timer = setTimeout(()=>{limit='timeout';worker.kill()},mode==='render' ? 9500 : 7500)
    worker.stdout.on('data',(part)=>{
      size+=part.length
      if (size>(mode==='render' ? 4 : 2)*1024*1024) {limit='size';worker.kill();return}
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
