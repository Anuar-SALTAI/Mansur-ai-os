import { getResolvedPDFJS } from 'unpdf'
import { documentByteLimit, documentPageLimit, documentTextLimit } from '../shared/knowledge.ts'

async function main() {
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > documentByteLimit) return { problem:'size' }
    chunks.push(chunk)
  }
  const data = Uint8Array.from(Buffer.concat(chunks,bytes))
  const { getDocument } = await getResolvedPDFJS()
  const task = getDocument({ data, stopAtErrors:true, enableXfa:false, isEvalSupported:false, useSystemFonts:false,
    disableFontFace:true, useWorkerFetch:false, disableRange:true, disableStream:true, disableAutoFetch:true, verbosity:0 })
  try {
    const document = await task.promise
    const pages = []
    const links = []
    let characters = 0
    let partial = false
    for (let number=1; number<=Math.min(document.numPages,documentPageLimit); number++) {
      const page = await document.getPage(number)
      const content = await page.getTextContent()
      let text = ''
      for (const item of content.items) {
        if (!('str' in item)) continue
        const line = item.str+(item.hasEOL ? '\n' : ' ')
        const remaining = documentTextLimit-characters
        text += line.slice(0,remaining)
        characters += Math.min(line.length,remaining)
        if (characters >= documentTextLimit) { partial = true; break }
      }
      pages.push(text)
      const annotations = await page.getAnnotations({intent:'display'})
      links.push(annotations.flatMap((entry)=>entry.subtype==='Link' && typeof entry.url==='string' && /^https?:\/\//iu.test(entry.url) &&
        entry.url.length<=1000 ? [entry.url] : []).slice(0,8))
      page.cleanup()
      if (partial) break
    }
    const metadata = await document.getMetadata().catch(()=>undefined)
    const title = typeof metadata?.info?.Title==='string' ? metadata.info.Title.slice(0,180) : undefined
    return { pages,links,partial:partial || pages.length < document.numPages,title }
  } finally { await task.destroy() }
}

const result = await main().catch((error)=>({problem:error.name==='PasswordException' ? 'blocked' : 'text'}))
process.stdout.write(JSON.stringify(result))
