import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { MansurCore } from '../../server/core.ts'
import { integrationApi, staticFiles, HOST } from '../../server/http.ts'
import { InternetTools } from '../../server/internet/tools.ts'
import { PublicWebTransport } from '../../server/internet/transport.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { TestMemory, closeTestServer, tempDirectory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
using directory = tempDirectory('mansur-browser-agents-')
using storage = new TestMemory(join(directory.path, 'memory.sqlite'))
storage.setInternetPolicy('local-owner', 'confirm', 'wikimedia')
const calls = []
const waiting = Promise.withResolvers()
let cancelled = false
const transport = new PublicWebTransport(async () => [{ address: '93.184.215.14', family: 4 }], async (url, _, __, signal) => {
  calls.push(url)
  if (url.searchParams.get('q') === 'slow archive') {
    waiting.resolve()
    try { await delay(15_000, undefined, { signal }) }
    catch (error) { cancelled = signal.aborted; throw error }
  }
  const search = url.pathname.includes('/search/page')
  const content = search ? JSON.stringify({ pages: [{ key: 'Area', title: 'Қазақстан географиясы' }] })
    : '<title>Қазақстан географиясы</title><main>Қазақстан географиясы бойынша сынақ дерегі. География Казахстана, участок площадью 412 гектаров.<script>document.cookie</script></main>'
  return { status: 200, headers: { 'content-type': search ? 'application/json' : 'text/html' },
    body: (async function* () { yield Buffer.from(content) })(), close() {} }
})
const core = new MansurCore(storage, new ModelRouter(new MockProvider()), undefined, undefined, new InternetTools(transport))
const password = 'synthetic-agent-browser-fixture'
const server = integrationApi({ core: () => core, password, files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))) })
let browser
try {
  server.listen(0, HOST)
  await once(server, 'listening')
  const origin = 'http://' + HOST + ':' + server.address().port
  browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: ['--disable-3d-apis'] })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' })
  const external = []
  const errors = []
  await context.addInitScript(() => localStorage.setItem('mansur.graphics', 'lite'))
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', (error) => errors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.goto(origin)
  await page.locator('#local-password').fill(password)
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  await button('Новый диалог').click()
  await page.getByLabel('Язык интерфейса').selectOption('kk')
  await page.locator('#message').fill('Қазақстан географиясы бойынша деректерді тексер')
  await button('Агенттер').click()
  const kk = page.getByRole('dialog', { name: 'Агенттер' })
  assert.match(await kk.getByLabel('Тапсырманың мақсаты').inputValue(), /географиясы/)
  await kk.getByLabel('Рұқсат етілген ашық іздеу сөздері').fill('Қазақстан географиясы')
  await kk.getByRole('button', { name: 'Тапсырманы бастау' }).click()
  await kk.getByText('Дереккөздерден тексерілген үзінділер және рецензия.').waitFor()
  await kk.getByRole('link', { name: 'Қазақстан географиясы' }).waitFor()
  assert.equal(await kk.getByRole('link', { name: 'Қазақстан географиясы' }).getAttribute('href'), 'https://kk.wikipedia.org/wiki/Area')
  assert.ok(!(await kk.textContent()).includes('document.cookie'))
  const bounds = await kk.boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 1366 && bounds.y + bounds.height <= 768)
  assert.equal(calls[0].searchParams.get('q'), 'Қазақстан географиясы')
  await kk.getByRole('button', { name: 'Жабу', exact: true }).click()
  await page.getByLabel('Интерфейс тілі').selectOption('ru')
  await button('Агенты').click()
  const ru = page.getByRole('dialog', { name: 'Агенты' })
  await ru.getByRole('link', { name: 'Қазақстан географиясы' }).waitFor()
  await ru.locator('summary').filter({ hasText: 'Новая задача' }).click()
  await ru.getByLabel('Цель задачи').fill('Уточнить состояние открытого архива')
  await ru.getByLabel('Разрешённые публичные поисковые слова').fill('slow archive')
  await ru.getByRole('button', { name: 'Запустить задачу' }).click()
  await waiting.promise
  await ru.getByRole('button', { name: 'Отменить задачу' }).click()
  await ru.getByRole('status').getByText(/Отменено/).waitFor()
  assert.ok(cancelled)
  await ru.getByRole('button', { name: 'Аварийная остановка агентов' }).click()
  await ru.getByText('Операции агентов заблокированы.').waitFor()
  await ru.getByRole('button', { name: 'Снять аварийную остановку' }).click()
  await ru.getByText('Операции агентов заблокированы.').waitFor({ state: 'hidden' })
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log('Chromium 1366×768: Russian and Kazakh agent panel, explicit chat task, real roles and sources, cancel and stop passed.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
