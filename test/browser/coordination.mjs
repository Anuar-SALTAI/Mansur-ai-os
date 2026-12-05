import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { closeTestServer, TestMemory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
using database = new TestMemory(':memory:')
const core = new MansurCore(database, new ModelRouter(new MockProvider()))
const login = 'synthetic-coordination-browser-fixture'
const server = integrationApi({ core: () => core, files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))), password: login })
const owner = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' }
let browser
try {
  server.listen(0, HOST)
  await once(server, 'listening')
  const origin = 'http://' + HOST + ':' + server.address().port
  browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: ['--disable-3d-apis'] })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' })
  const external = []
  const pageErrors = []
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    external.push(url.href)
    return route.abort()
  })
  await context.addInitScript(() => localStorage.setItem('mansur.graphics', 'lite'))
  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  async function authenticate(label) {
    await page.locator('#local-password').fill(login)
    await button(label).click()
    await page.locator('.mansur-workspace').waitFor()
  }
  async function send(goal, label) {
    await page.locator('#message').fill(goal)
    await button(label).click()
  }
  await page.goto(origin)
  await authenticate('Войти')
  await button('Новый диалог').click()
  await send('Привет, Мансур', 'Отправить')
  await page.locator('.mansur-transcript').getByText(/Запрос принят/).waitFor()
  assert.equal(core.agents.view(owner).tasks.length, 0)
  await send('Сопоставь варианты развития школы, проверь ограничения, оцени риски и предложи план действий по этапам', 'Отправить')
  await page.getByText(/Предлагаю привлечь исследователя и рецензента/).waitFor()
  assert.equal(await page.getByRole('dialog', { name: 'Агенты' }).count(), 0)
  assert.equal(core.agents.view(owner).tasks.length, 0)
  await button('Запустить задачу').click()
  await page.getByText('Проверяемых сведений для вывода недостаточно.', { exact: true }).waitFor()
  await button('Подробности задачи').click()
  const panel = page.getByRole('dialog', { name: 'Агенты' })
  await panel.getByText('Итоговый отчёт', { exact: true }).waitFor()
  await panel.locator('summary').filter({ hasText: 'Маршрутизация и модели' }).click()
  await panel.getByLabel('Запуск агентов', { exact: true }).selectOption('auto')
  await panel.getByLabel('Подтверждаю изменения способов запуска и полномочий').check()
  await panel.getByRole('button', { name: 'Сохранить настройки агентов' }).click()
  await panel.locator('label').filter({ hasText: 'Подтверждаю изменения способов запуска и полномочий' }).locator('input:not(:checked)').waitFor()
  assert.equal(core.agents.preferences(owner).mode, 'auto')
  await panel.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.getByLabel('Язык интерфейса').selectOption('kk')
  await send('Қазақстанның 2026 жылғы демографиялық жағдайын талдап, 2025 жылмен салыстыр. Туу мен өлімді тексеріп, қорытынды жаса.', 'Жіберу')
  await page.getByText('Тексерілетін дерек жеткіліксіз.', { exact: true }).waitFor()
  assert.equal(core.agents.view(owner).tasks.length, 2)
  await page.reload()
  await authenticate('Кіру')
  await page.getByText('Тексерілетін дерек жеткіліксіз.', { exact: true }).waitFor()
  assert.equal(await button('Тапсырма мәліметтері').count(), 2)
  assert.equal(core.agents.view(owner).ownerCost.spent, 0)
  assert.deepEqual(external, [])
  assert.deepEqual(pageErrors, [])
  console.log('Chromium 1366×768: ordinary chat, in-chat proposal, durable reports and costs, Russian/Kazakh settings and authorized auto mode passed.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
