import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { MansurCore } from '../../server/core.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { InternetTools } from '../../server/internet/tools.ts'
import { PublicWebTransport } from '../../server/internet/transport.ts'
import { closeTestServer, TestMemory, tempDirectory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
using directory = tempDirectory('mansur-internet-browser-')
using storage = new TestMemory(join(directory.path, 'fixture.sqlite'))
const requests = []
const pendingRequest = Promise.withResolvers()
let cancelled = false
const transport = new PublicWebTransport(async () => [{ address: '93.184.215.14', family: 4 }], async (url, _address, _headers, signal) => {
  requests.push(url.href)
  if (url.searchParams.get('q') === 'slow public topic') {
    pendingRequest.resolve()
    await new Promise((_, reject) => signal.addEventListener('abort', () => {
      cancelled = true
      reject(signal.reason)
    }, { once: true }))
  }
  const json = url.pathname.endsWith('/search/page')
  const content = json ? JSON.stringify({ pages: [{ key: 'Fixture', title: 'Қазақстан географиясы' }] })
    : url.hostname === 'stat.gov.kz'
      ? '<title>Официальная демографическая статистика</title><main><h2>Қаңтар–қазан, 2025 және 2026</h2><table><tr><td>Туу</td><td>32 000</td><td>28 000</td></tr><tr><td>Өлім</td><td>10 000</td><td>11 000</td></tr><tr><td>Табиғи өсім</td><td>22 000</td><td>17 000</td></tr></table></main>'
      : '<title>Проверенный источник</title><main>Қазақстан географиясы. Это тестовый абзац из публичного источника. <script>alert(document.cookie)</script></main>'
  return { status: 200, headers: { 'content-type': json ? 'application/json' : 'text/html' },
    body: (async function* () { yield Buffer.from(content) })(), close() {} }
})
const core = new MansurCore(storage, new ModelRouter(new MockProvider()), undefined, undefined, new InternetTools(transport))
const password = 'synthetic-internet-fixture'
const server = integrationApi({ core: () => core, password,
  files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))) })
let browser
try {
  server.listen(0, HOST)
  await once(server, 'listening')
  const origin = `http://${HOST}:${server.address().port}`
  browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: ['--disable-3d-apis'] })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' })
  await context.addInitScript(() => localStorage.setItem('mansur.graphics', 'lite'))
  const external = []
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const settings = page.getByRole('dialog', { name: 'Настройки моделей' })
  const compose = page.locator('.mansur-compose')
  await page.goto(origin)
  await page.locator('#local-password').fill(password)
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  assert.equal(await compose.getByText('Исследование', { exact: true }).count(), 0)
  await button('Новый диалог').click()
  await button('Настройки моделей').click()
  await settings.getByText('Интернет', { exact: true }).click()
  await settings.getByLabel('Доступ к интернету').selectOption('confirm')
  assert.equal(await settings.getByRole('button', { name: 'Сохранить настройки интернета' }).isEnabled(), false)
  await settings.getByLabel('Разрешаю выбранный режим и сервис').check()
  await settings.getByRole('button', { name: 'Сохранить настройки интернета' }).click()
  await settings.getByRole('button', { name: 'Закрыть' }).click()

  await compose.locator('summary').filter({ hasText: 'Исследование' }).click()
  await compose.getByLabel('Язык поиска').selectOption('kk')
  await compose.getByLabel('Публичные поисковые слова').fill('Қазақстан географиясы')
  assert.equal(await button('Найти').isEnabled(), false)
  await compose.getByLabel('Разрешаю отправить указанные поисковые слова или открыть этот URL').check()
  await button('Найти').click()
  const sources = page.getByRole('region', { name: 'Источники' })
  await sources.getByRole('link', { name: 'Проверенный источник' }).waitFor()
  assert.equal(await sources.getByRole('link').getAttribute('href'), 'https://kk.wikipedia.org/wiki/Fixture')
  assert.equal(new URL(requests[0]).searchParams.get('q'), 'Қазақстан географиясы')
  assert.ok(!(await page.locator('.mansur-transcript').textContent()).includes('document.cookie'))
  const bounds = await sources.boundingBox()
  assert.ok(bounds && bounds.width <= 1366 && bounds.height <= 768)

  await button('Сохранить заметку').click()
  const memory = page.getByRole('dialog', { name: 'Долговременная память' })
  assert.equal(await memory.getByLabel('Название', { exact: true }).inputValue(), 'Проверенный источник')
  await memory.getByLabel('Содержание', { exact: true }).fill('Моя заметка о проверенном источнике')
  await memory.getByLabel('Проверил запись и подтверждаю сохранение').check()
  await memory.getByRole('button', { name: 'Сохранить запись', exact: true }).click()
  await memory.getByText('Запись сохранена.', { exact: true }).waitFor()
  assert.equal(await memory.getByRole('link', { name: 'Источник' }).getAttribute('href'), 'https://kk.wikipedia.org/wiki/Fixture')
  await memory.getByRole('button', { name: 'Закрыть', exact: true }).click()

  await compose.locator('summary').filter({ hasText: 'Исследование' }).click()
  await compose.getByLabel('Публичные поисковые слова').fill('slow public topic')
  await compose.getByLabel('Разрешаю отправить указанные поисковые слова или открыть этот URL').check()
  await button('Найти').click()
  await pendingRequest.promise
  await page.getByRole('status').getByText('Ищу источники', { exact: true }).waitFor()
  await button('Остановить').click()
  await page.locator('.mansur-transcript .mansur-turn-state').last().waitFor()
  assert.equal(cancelled, true)
  assert.equal(requests.length, 3)

  const demography = 'Қазақстанның 2026 жылғы демографиялық жағдайын талдап, 2025 жылмен салыстыр. Халықтың табиғи өсімі, туу және өлім көрсеткіштері бойынша қорытынды жаса. Ресми дереккөздерге сүйен'
  await page.locator('#message').fill(demography)
  await button('Ответить с источниками').waitFor()
  assert.equal(requests.length, 3)
  assert.equal(await compose.locator('details').first().getAttribute('open'), null)
  await button('Ответить с источниками').click()
  const analysisSources = page.getByRole('region', { name: 'Источники' }).last()
  await analysisSources.getByRole('link', { name: 'Официальная демографическая статистика' }).waitFor()
  assert.match(await analysisSources.getByRole('link').first().getAttribute('href'), /^https:\/\/stat\.gov\.kz\//)
  assert.ok(requests.slice(3).every((url) => new URL(url).hostname === 'stat.gov.kz'))
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  console.log('Chromium 1366×768: settings, Kazakh search, direct chat approval, safe source links, saved provenance and cancellation passed.')
} finally {
  await browser?.close()
  await closeTestServer(server)
  await core.stop()
}
