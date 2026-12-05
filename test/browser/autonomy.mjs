import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Autonomy } from '../../server/autonomy/service.ts'
import { minute } from '../../server/autonomy/calendar.ts'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { closeTestServer, TestMemory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
using db = new TestMemory(':memory:')
const core = new MansurCore(db, new ModelRouter(new MockProvider()))
const login = 'synthetic-autonomy-browser-fixture'
let now = Math.ceil(Date.now() / minute) * minute
core.autonomy = new Autonomy(db, core.agents, undefined, () => now)
const owner = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' }
const server = integrationApi({ core: () => core, files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))), password: login })
let browser
try {
  server.listen(0, HOST)
  await once(server, 'listening')
  const origin = 'http://' + HOST + ':' + server.address().port
  assert.equal((await fetch(origin + '/api/v1/autonomy')).status, 401)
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
  await page.goto(origin)
  await authenticate('Войти')
  await button('Новый диалог').click()
  await page.locator('#message').fill('Каждый день в 09:00 изучай новые возможности в сфере государственных закупок и готовь отчёт')
  await button('Отправить').click()
  await button('Проверить проект расписания').click()
  const panel = page.getByRole('dialog', { name: 'Задачи' })
  await panel.getByLabel('Цель', { exact: true }).waitFor()
  assert.match(await panel.getByLabel('Цель', { exact: true }).inputValue(), /^изучай новые возможности/)
  assert.match(await panel.getByLabel('Первый запуск', { exact: true }).inputValue(), /T09:00$/)
  assert.equal(await panel.getByLabel('Повторение').inputValue(), 'daily')
  const approve = panel.getByLabel('Утверждаю цель, время, модели и предел расходов')
  assert.equal(await panel.getByRole('button', { name: 'Утвердить и активировать' }).isEnabled(), false)
  assert.equal(core.autonomy.view(owner).schedules.length, 0)
  const box = await approve.boundingBox()
  assert.ok(box && box.width <= 20)
  await approve.check()
  await panel.getByRole('button', { name: 'Утвердить и активировать' }).click()
  await panel.getByText(/Активно · Ежедневно · Следующий запуск/).waitFor()
  const scheduled = core.autonomy.view(owner).schedules[0]
  assert.equal(scheduled.budgetCents, 0)
  assert.equal(scheduled.totalCents, 0)
  await panel.getByRole('button', { name: 'Приостановить', exact: true }).click()
  await panel.getByText(/На паузе · Ежедневно/).waitFor()
  await panel.getByRole('button', { name: 'Возобновить', exact: true }).click()
  assert.equal(await panel.getByRole('button', { name: 'Возобновить', exact: true }).first().isEnabled(), false)
  await approve.check()
  await panel.getByRole('button', { name: 'Возобновить', exact: true }).first().click()
  await panel.getByText(/Активно · Ежедневно/).waitFor()
  await panel.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.close()
  now = scheduled.nextAt
  core.autonomy.tick()
  const run = core.autonomy.view(owner).runs[0]
  await core.agents.waitFor(run.id)
  core.autonomy.tick()
  assert.equal(core.autonomy.view(owner).runs[0].state, 'completed')
  const reopened = await context.newPage()
  reopened.on('pageerror', (error) => pageErrors.push(error.message))
  await reopened.goto(origin)
  await reopened.locator('#local-password').fill(login)
  await reopened.getByRole('button', { name: 'Войти', exact: true }).click()
  await reopened.locator('.mansur-workspace').waitFor()
  await reopened.getByText('Проверяемых сведений для вывода недостаточно.', { exact: true }).waitFor()
  await reopened.getByLabel('Язык интерфейса').selectOption('kk')
  await reopened.getByRole('button', { name: 'Тапсырмалар', exact: true }).click()
  const kazakh = reopened.getByRole('dialog', { name: 'Тапсырмалар' })
  await kazakh.getByRole('button', { name: /Есеп дайын/ }).click()
  await kazakh.getByRole('region', { name: 'Нәтиже' }).waitFor()
  await kazakh.getByRole('button', { name: 'Оқылған деп белгілеу' }).click()
  await kazakh.getByRole('button', { name: 'Оқылған деп белгілеу' }).waitFor({ state: 'hidden' })
  assert.equal(core.autonomy.view(owner).unread, 0)
  assert.ok((await kazakh.boundingBox()).width <= 1366)
  assert.deepEqual(external, [])
  assert.deepEqual(pageErrors, [])
  console.log('Chromium 1366×768: Russian draft and approval, pause/resume, closed-tab execution, persisted report, Kazakh notices, and no external requests passed.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
