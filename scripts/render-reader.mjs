import { chromium } from 'playwright-core'
import { documentByteLimit } from '../shared/knowledge.ts'

const sandboxUrl = 'https://reader.invalid/document'
const policy = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; worker-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; media-src 'none'; font-src 'none'"

async function render() {
  const chunks=[]
  let size=0
  for await (const part of process.stdin) {
    size+=part.length
    if(size>documentByteLimit)return {problem:'size'}
    chunks.push(part)
  }
  const bytes=Buffer.concat(chunks,size)
  const executablePath=process.env.MANSUR_READER_CHROMIUM
  if(!executablePath)return {problem:'render_unavailable'}
  let browser
  const shutdown=()=>void browser?.close().catch(()=>{})
  process.once('SIGTERM',shutdown)
  try {
    browser=await chromium.launch({executablePath,headless:true,chromiumSandbox:true,timeout:3500,args:[
      '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>','--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-extensions','--disable-sync','--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--renderer-process-limit=1','--js-flags=--max-old-space-size=64',
    ]})
    const context=await browser.newContext({acceptDownloads:false,serviceWorkers:'block',permissions:[],bypassCSP:false})
    await context.routeWebSocket('**/*',(socket)=>socket.close())
    let served=false
    await context.route('**/*',async(route)=>{
      const request=route.request()
      if(!served && request.url()===sandboxUrl && request.isNavigationRequest() && request.method()==='GET'){
        served=true
        await route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:bytes,
          headers:{'content-security-policy':policy,'x-content-type-options':'nosniff','referrer-policy':'no-referrer'}})
      } else await route.abort('blockedbyclient')
    })
    const page=await context.newPage()
    page.on('popup',(popup)=>void popup.close())
    page.on('dialog',(dialog)=>void dialog.dismiss())
    await page.goto(sandboxUrl,{waitUntil:'domcontentloaded',timeout:2500})
    // Script effects must appear in an ordinary document root. Persistent SPA/API calls are outside this mode.
    await page.waitForFunction(()=>document.body?.innerText.trim().length>=120,{},{timeout:1000}).catch(()=>{})
    const html=await page.content()
    if(Buffer.byteLength(html)>documentByteLimit)return {problem:'size'}
    return {html}
  } catch {return {problem:'render_unavailable'}}
  finally {
    await browser?.close().catch(()=>{})
    process.off('SIGTERM',shutdown)
  }
}
const output=await render().catch(()=>({problem:'render_unavailable'}))
process.stdout.write(JSON.stringify(output))
