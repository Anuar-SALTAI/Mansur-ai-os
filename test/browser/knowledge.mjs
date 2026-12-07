import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST,integrationApi,staticFiles } from '../../server/http.ts'
import { InternetTools } from '../../server/internet/tools.ts'
import { PublicWebTransport } from '../../server/internet/transport.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { closeTestServer,TestMemory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const password='synthetic research browser phrase'
const source='https://adilet.zan.kz/rus/docs/Z2400000106'
const alternate='https://old.adilet.zan.kz/rus/docs/Z2400000106'
const calls=[]
const transport=new PublicWebTransport(async()=>[{address:'93.184.215.14',family:4}],async(url)=>{
  calls.push(url.href)
  if(url.href===source)return {status:200,headers:{'content-type':'text/html'},
    body:(async function*(){yield Buffer.from('<main id="root"></main><script>const ready=true</script>')})(),close(){}}
  const data='<title>Учебная фикстура №106-VIII</title><meta name="datePublished" content="2024-01-01"><main>'+
    '<h2>Статья 1. Синтетический документ</h2><p>1. Пункт про условия проверки учебного документа.</p></main>'
  return {status:200,headers:{'content-type':'text/html'},body:(async function*(){yield Buffer.from(data)})(),close(){}}
})
using db=new TestMemory(':memory:')
db.setInternetPolicy('local-owner','confirm','wikimedia')
const core=new MansurCore(db,new ModelRouter(new MockProvider()),undefined,undefined,new InternetTools(transport))
const server=integrationApi({ core:()=>core,password,files:staticFiles(fileURLToPath(new URL('../../dist',import.meta.url))) })
let browser
try {
  server.listen(0,HOST)
  await once(server,'listening')
  const origin='http://'+HOST+':'+server.address().port
  browser=await chromium.launch({executablePath:process.env.MANSUR_TEST_CHROMIUM || undefined,args:['--disable-3d-apis']})
  const context=await browser.newContext({viewport:{width:1366,height:768},reducedMotion:'reduce'})
  await context.addInitScript(()=>localStorage.setItem('mansur.graphics','lite'))
  const external=[]
  await context.route('**/*',(route)=>{
    if (new URL(route.request().url()).origin===origin) return route.continue()
    external.push(route.request().url())
    return route.abort()
  })
  const page=await context.newPage()
  const faults=[]
  page.on('pageerror',(error)=>faults.push(error.message))
  await page.goto(origin)
  await page.locator('#local-password').fill(password)
  const button=(name)=>page.getByRole('button',{name,exact:true})
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  await button('Новый диалог').click()
  await button('Агенты').click()
  const panel=page.getByRole('dialog',{name:'Агенты'})
  await panel.getByText('Укажите цель задачи.',{exact:true}).waitFor()
  await panel.locator('textarea').first().fill('Проверь условия учебного документа')
  await panel.getByLabel('Разрешённые публичные поисковые слова').fill(source)
  await panel.getByText('Запуск разрешает чтение именно этого адреса. Поисковый сервис вызван не будет.').waitFor()
  await panel.getByText('Чтение разрешённых источников',{exact:true}).click()
  await panel.getByLabel('Разрешить чтение официальных альтернатив при отказе').check()
  await button('Подставить известные официальные адреса').click()
  await panel.getByLabel('Адреса альтернатив, по одному в строке').fill(alternate)
  await button('Запустить задачу').click()
  await panel.getByText('Исследовательская цель · Доказательств недостаточно').waitFor()
  await button('Открыть документ · Учебная фикстура №106-VIII').click()
  const library=panel.getByRole('region',{name:'Исследовательские материалы'})
  await library.getByText('Известный издатель · Текст извлечён в пределах файла · Фрагменты 1').waitFor()
  await library.getByLabel('Поиск по разделам').fill('проверки учебного')
  await button('Найти').click()
  await library.getByText(/Статья 1\. Синтетический документ/u).first().waitFor()
  await library.getByText('Черновик из прочитанных фрагментов',{exact:true}).click()
  await library.getByLabel('Наименование редакции').fill('Учебная версия')
  await library.getByLabel('Проверять до').fill('2035-01-01')
  await library.getByLabel('Специализация агента').fill('TENDER AGENT')
  await button('Подтвердить передачу в Академию').click()
  await library.getByText('Черновик добавлен в библиотеку Академии и ждёт отдельной проверки.').waitFor()
  const stored=db.academy.materials('local-owner')
  assert.equal(stored.length,1)
  assert.equal(stored[0].status,'proposed')
  assert.equal(stored[0].source,alternate)
  await library.getByLabel('Документ HTML, TXT или PDF').setInputFiles({name:'local-guide.txt',mimeType:'text/plain',
    buffer:Buffer.from('Chapter 2. Camera calibration\nA local camera manual for browser testing.')})
  await button('Импортировать локально').click()
  await library.getByText(/Локальный импорт, происхождение требует проверки/u).waitFor()
  await button('Закрыть').click()
  await page.getByLabel('Язык интерфейса').selectOption('kk')
  await button('Агенттер').click()
  await button('Зерттеу материалдары').click()
  await page.getByRole('region',{name:'Зерттеу материалдары'}).getByLabel('HTML, TXT немесе PDF құжаты').waitFor()
  assert.deepEqual(calls,[source,alternate])
  assert.deepEqual(external,[])
  assert.deepEqual(faults,[])
  console.log('Chromium 1366×768: explicit fallback, disabled-state explanation, distinct research outcome, indexed article, Academy proposal, local TXT import and Russian/Kazakh interface.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
