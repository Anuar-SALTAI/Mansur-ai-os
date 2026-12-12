import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST,integrationApi,staticFiles } from '../../server/http.ts'
import { InternetTools } from '../../server/internet/tools.ts'
import { PublicWebTransport } from '../../server/internet/transport.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { LessonModel } from '../fixtures/learning.ts'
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
const luna=new LessonModel(),terra=new LessonModel()
const core=new MansurCore(db,new ModelRouter(new MockProvider(),[
  {id:'gpt-6-luna',provider:'openai',client:luna},{id:'gpt-6.1-terra',provider:'openai',client:terra},
]),undefined,undefined,new InternetTools(transport))
db.billing.setLimits('local-owner',{requestCents:20,dayCents:100,monthCents:500})
const owner={userId:'local-owner',channel:'local-web',deviceId:'loopback'}
const proposal=core.factory.propose(owner,{specialization:'TENDER AGENT',locale:'ru'})
const record=core.factory.view(owner).proposals.find(({id})=>id===proposal.id)
core.factory.manage(owner,{action:'approve',id:proposal.id,revision:record.revision,passport:record.passport,confirmed:true})
const programme=core.academy.manage(owner,{action:'tender',confirmed:true,agent:proposal.id,version:'1',materials:[],
  budgetCents:0,deadline:'2090-01-01',renewalDays:30}).id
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
  await library.locator('summary').filter({hasText:/^Учебные модули$/u}).click()
  const modules=library.getByRole('region',{name:'Учебные модули'})
  await modules.getByLabel('Цели исследования, по одной в строке').fill('Статья 1. Условия проверки')
  await modules.getByRole('button',{name:'Начать локальный разбор'}).click()
  await modules.getByText('Разбор завершён · 1/1').waitFor()
  await modules.getByText('Статья 1. Условия проверки · Структура и формулировки сверены локально').click()
  await modules.getByText('Сверены с индексом').waitFor()
  await modules.getByText('Актуальность не подтверждена').waitFor()
  await modules.locator('summary').filter({hasText:/^Добавить модули в черновик программы$/u}).click()
  await modules.getByLabel('Программа Академии').selectOption(programme)
  await modules.getByLabel('Обозначение редакции').fill('Учебная редакция')
  await modules.getByLabel('Срок проверки материала').fill('2090-01-01')
  await modules.getByRole('button',{name:'Добавить модули в черновик программы'}).click()
  await modules.getByText('Создан черновик новой версии программы. Материалы ждут отдельной проверки в Академии.').waitFor()
  assert.equal(db.academy.programs('local-owner').length,2)
  assert.ok(db.academy.materials('local-owner').some(({lesson})=>lesson?.evidence?.[0]?.quote.quote.includes('условия проверки')))
  await modules.getByText('Профессиональный разбор',{exact:true}).click()
  await modules.getByLabel('Разобрать Закон №106-VIII по четырём темам').uncheck()
  await modules.getByRole('button',{name:'Рассчитать предельную стоимость'}).click()
  await modules.getByText(/Утверждённый предел/u).waitFor()
  const startPaid=modules.getByRole('button',{name:'Утвердить бюджет и начать'})
  assert.ok(await startPaid.isDisabled())
  assert.equal(luna.counts+terra.counts,0)
  await modules.getByLabel(/Разрешаю передать OpenAI/u).check()
  await startPaid.click()
  await modules.getByText('Статья 1. Условия проверки · Содержательное покрытие').click()
  await modules.getByText('Вопрос и эталонный ответ').waitFor()
  assert.deepEqual(luna.calls.map(({name})=>name),['mansur_learning_plan_v2','mansur_learning_research_v2'])
  assert.deepEqual(terra.calls.map(({name})=>name),['mansur_learning_review_v2','mansur_learning_synthesis_v2'])
  await modules.locator('summary').filter({hasText:/^Бесплатная диагностика сохранённого исследования$/u}).click()
  await modules.getByRole('button',{name:'Бесплатная диагностика сохранённого исследования'}).click()
  await modules.getByText(/Ссылки сверены с индексом/u).waitFor()
  await modules.getByRole('button',{name:'Рассчитать стоимость итоговой проверки'}).click()
  await modules.getByText(/Итоговая проверка модуля.*Максимум генераций 1/u).waitFor()
  assert.equal(luna.calls.length+terra.calls.length,4)
  assert.ok(await startPaid.isDisabled())
  await modules.getByLabel(/Разрешаю передать OpenAI необходимые выдержки/u).check()
  await startPaid.click()
  await modules.getByText('Проверка по сохранённому разбору · Модуль 1').waitFor()
  await modules.getByText('Статья 1. Условия проверки · Содержательное покрытие').waitFor()
  assert.equal(luna.calls.length,2)
  assert.equal(terra.calls.length,3)
  luna.rewrite=(name,json)=>name==='mansur_learning_plan_v2' ? '{"objectives":{"o99":[]}}' : json
  await modules.getByRole('button',{name:'Рассчитать предельную стоимость'}).click()
  await modules.getByLabel(/Разрешаю передать OpenAI/u).check()
  await startPaid.click()
  await modules.getByRole('alert').filter({hasText:'Структура ответа не соответствует схеме этапа.'}).waitFor()
  await modules.getByText('Диагностика этапа',{exact:true}).click()
  await modules.getByText('$.objectives.o1',{exact:true}).waitFor()
  await modules.getByText(/Идентификатор запроса.*req_fixture_3/u).waitFor()
  assert.equal(terra.calls.length,3)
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
  console.log('Chromium 1366×768: local learning and diagnostics, Academy draft, opt-in synthesis and reuse, safe schema diagnostics, TXT import, Russian/Kazakh interface.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
