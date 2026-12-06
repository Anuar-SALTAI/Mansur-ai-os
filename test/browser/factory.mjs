import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { closeTestServer, TestMemory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const size = { width: 1366, height: 768 }
const passphrase = 'synthetic factory browser phrase'
using db = new TestMemory(':memory:')
const core = new MansurCore(db, new ModelRouter(new MockProvider()))
const server = integrationApi({ core: () => core, password: passphrase,
  files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))) })
let browser
try {
  server.listen(0, HOST)
  await once(server, 'listening')
  const origin = 'http://' + HOST + ':' + server.address().port
  browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: ['--disable-3d-apis'] })
  const context = await browser.newContext({ viewport: size, reducedMotion: 'reduce' })
  const external = []
  await context.addInitScript(() => localStorage.setItem('mansur.graphics', 'lite'))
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
  await page.goto(origin)
  await page.locator('#local-password').fill(passphrase)
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  await button('Агенты').click()
  await button('Agent Factory').click()
  const panel = page.getByRole('dialog', { name: 'Agent Factory' })
  await panel.getByRole('button', { name: 'MANSUR', exact: true }).waitFor()
  const label = 'Аналитик учебного склада'
  await panel.getByLabel('Предложить специализацию').fill(label)
  await panel.getByRole('button', { name: 'Создать предложение', exact: true }).click()
  await panel.getByRole('region', { name: 'Предложения и решения' }).getByRole('button', { name: label }).click()
  await panel.getByLabel('Ожидаемая польза').fill('Проверяемая сводка для учебного склада.')
  await panel.getByRole('button', { name: 'Утвердить паспорт', exact: true }).click()
  await panel.getByRole('region', { name: 'Реестр' }).getByRole('button', { name: label }).click()
  await panel.getByLabel('Синтетический пример для испытания').fill('В учебном складе 17 единиц.')
  await panel.getByLabel('Ожидаемый фрагмент ответа').fill('17 единиц')
  await panel.getByRole('button', { name: 'Утвердить и запустить испытание' }).click()
  const result = panel.locator('summary').filter({ hasText: /v1 · mock · Завершён/u })
  await result.click()
  await panel.getByText(/Ожидаемый фрагмент ответа · 17 единиц · Найден/u).waitFor()
  const bounds = await panel.boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= size.width && bounds.y + bounds.height <= size.height)
  await panel.getByRole('button', { name: 'Закрыть', exact: true }).first().click()
  await page.getByLabel('Язык интерфейса').selectOption('kk')
  await button('Агенттер').click()
  await button('Agent Factory').click()
  await panel.getByRole('heading', { name: 'Тізілім' }).waitFor()
  await panel.getByLabel('Мамандық ұсыну').waitFor()
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  console.log('Chromium 1366×768: bilingual registry, proposal editing, local approval, actual Mock execution and recorded result passed.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
