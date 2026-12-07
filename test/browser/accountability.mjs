import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { closeTestServer, TestMemory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const viewport = { width:1366,height:768 }
const owner = { userId:'local-owner',channel:'local-web',deviceId:'loopback' }
const passphrase = 'synthetic accountability browser phrase'
using memory = new TestMemory(':memory:')
const core = new MansurCore(memory,new ModelRouter(new MockProvider()))
const { id } = core.factory.propose(owner,{specialization:'TENDER AGENT',locale:'ru'})
const proposal = core.factory.view(owner).proposals.find((entry)=>entry.id===id)
core.factory.manage(owner,{action:'approve',id,revision:proposal.revision,passport:proposal.passport,confirmed:true})
for (const _attempt of [1,2]) {
  const synthetic = { id:randomUUID(),sender:{id:'master',version:'0.6.1'},recipient:{id,version:'1'},
    model:'gpt-6-luna',task:'Синтетическое задание для интерфейса.',expected:'тестовое требование',budgetCents:0 }
  memory.factory.start(owner.userId,synthetic)
  memory.factory.finish(owner.userId,synthetic,'completed',{answer:'Проверка фикстуры.',limitations:'',evidence:[],criterionMet:false})
}
const server = integrationApi({ core:()=>core,password:passphrase,files:staticFiles(fileURLToPath(new URL('../../dist',import.meta.url))) })
let browser
try {
  server.listen(0,HOST)
  await once(server,'listening')
  const origin = 'http://'+HOST+':'+server.address().port
  assert.equal((await fetch(origin+'/api/v1/accountability')).status,401)
  assert.equal((await fetch(origin+'/api/v1/accountability',{method:'POST',headers:{
    Origin:'https://untrusted.example.com','Content-Type':'application/json',
  },body:'{}'})).status,403)
  browser = await chromium.launch({ executablePath:process.env.MANSUR_TEST_CHROMIUM || undefined,args:['--disable-3d-apis'] })
  const context = await browser.newContext({viewport,reducedMotion:'reduce'})
  await context.addInitScript(()=>localStorage.setItem('mansur.graphics','lite'))
  const external = [], errors = []
  await context.route('**/*',(route)=>{
    const target = new URL(route.request().url()).origin
    if (target===origin) return route.continue()
    external.push(target)
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror',(error)=>errors.push(error.message))
  const press = (name)=>page.getByRole('button',{name,exact:true}).click()
  const show = async (name,scope)=>{
    const summary = scope.locator('summary').filter({hasText:name}).first()
    await summary.waitFor()
    if (!await summary.evaluate((node)=>node.parentElement.open)) await summary.click()
  }
  await page.goto(origin)
  await page.locator('#local-password').fill(passphrase)
  await press('Войти')
  await page.locator('.mansur-workspace').waitFor()
  await press('Агенты')
  await press('Ответственность агентов')
  const panel = page.getByRole('dialog',{name:'Ответственность агентов'})
  await panel.getByText('Показатели за 30 дней',{exact:true}).waitFor()
  await panel.getByRole('combobox',{name:'Агенты',exact:true}).selectOption(id)
  await show(/TENDER AGENT v1/u,panel.getByRole('region',{name:'Агенты'}))
  await panel.getByText(/Проверенные критерии · 0\/2/u).first().waitFor()
  await show(/^Предложения MANSUR$/u,panel)
  await show(/Дополнить инструкции агента/u,panel)
  async function approve(label) {
    const button = panel.getByRole('button',{name:label,exact:true})
    await button.click()
    const response = page.waitForResponse((item)=>item.url().endsWith('/api/v1/accountability') && item.request().method()==='POST')
    await panel.getByRole('group',{name:label,exact:true}).getByRole('button',{name:'Подтвердить',exact:true}).click()
    assert.ok((await response).ok())
  }
  await approve('Проверить')
  await panel.getByText('Проверены версия, структура и допустимая область изменения.',{exact:true}).waitFor()
  await approve('Утвердить')
  await approve('Применить')
  await panel.locator('summary').filter({hasText:/TENDER AGENT v2/u}).waitFor()
  await approve('Откатить')
  await panel.locator('summary').filter({hasText:/TENDER AGENT v3/u}).waitFor()
  await panel.getByLabel('Ежедневно',{exact:true}).check()
  await panel.getByLabel('Еженедельно',{exact:true}).check()
  await approve('Сохранить расписание')
  assert.equal(memory.accountability.schedule(owner.userId,'UTC').daily,true)
  assert.equal(memory.accountability.schedule(owner.userId,'UTC').weekly,true)
  const bounds = await panel.boundingBox()
  assert.ok(bounds && bounds.x>=0 && bounds.y>=0 && bounds.x+bounds.width<=viewport.width && bounds.y+bounds.height<=viewport.height)
  await press('Закрыть')
  await page.getByLabel('Язык интерфейса').selectOption('kk')
  await press('Агенттер')
  await press('Агенттердің жауапкершілігі')
  const kazakh = page.getByRole('dialog',{name:'Агенттердің жауапкершілігі'})
  await kazakh.getByText('30 күннің көрсеткіштері',{exact:true}).waitFor()
  await kazakh.getByText('Agent Office оқиғалар ағыны',{exact:true}).waitFor()
  assert.deepEqual(errors,[])
  assert.deepEqual(external,[])
  console.log('Chromium 1366×768: bilingual Accountability, recorded criteria, owner-only verification/approval/apply/rollback, local schedules and no external calls.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
