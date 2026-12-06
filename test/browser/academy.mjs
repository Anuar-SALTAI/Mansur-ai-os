import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { closeTestServer, TestMemory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const viewport = { width: 1366, height: 768 }
const passphrase = 'synthetic academy browser phrase'
const owner = { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' }
using db = new TestMemory(':memory:')
const core = new MansurCore(db, new ModelRouter(new MockProvider()))
const { id } = core.factory.propose(owner, { specialization: 'TENDER AGENT', locale: 'ru' })
const draft = core.factory.view(owner).proposals.find((entry) => entry.id === id)
core.factory.manage(owner, { action: 'approve', id, revision: draft.revision, passport: draft.passport, confirmed: true })

const server = integrationApi({ core: () => core, password: passphrase, files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))) })
let browser
try {
  server.listen(0, HOST)
  await once(server, 'listening')
  const origin = 'http://' + HOST + ':' + server.address().port
  assert.equal((await fetch(origin + '/api/v1/agent-academy')).status, 401)
  assert.equal((await fetch(origin + '/api/v1/agent-academy', { method: 'POST', headers: {
    Origin: 'https://untrusted.example.com', 'Content-Type': 'application/json',
  }, body: '{}' })).status, 403)
  browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: ['--disable-3d-apis'] })
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' })
  await context.addInitScript(() => localStorage.setItem('mansur.graphics', 'lite'))
  const external = [], errors = []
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
  await page.locator('#local-password').fill(passphrase)
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  const chat = page.locator('textarea').first()
  await chat.fill('Мансұр, бізде қанша агент бар?')
  await button('Отправить').click()
  await page.getByText(/В реестре 4 агентов/u).waitFor()
  await button('Агенты').click()
  await button('Agent Academy').click()
  const panel = page.getByRole('dialog', { name: 'Agent Academy' })
  await panel.getByLabel('Агент', { exact: true }).selectOption(id)
  const confirm = panel.getByLabel('Подтверждаю выбранное действие')
  await panel.getByText('Учебные материалы', { exact: true }).click()
  const library = panel.getByRole('group', { name: 'Редактор материала', exact: true })
  await library.getByLabel('Название', { exact: true }).fill('Учебная памятка')
  await library.getByLabel('URL источника').fill('https://learning.example.com/')
  await library.getByLabel('Редакция').fill('Учебная редакция')
  await library.getByLabel('Дата публикации').fill('2025-01-01')
  await library.getByLabel('Актуален до').fill('2099-01-01')
  await library.getByLabel('Специализация').fill('TENDER AGENT')
  await library.getByLabel('Фрагмент').fill('Учебные данные содержат только пример финансового расчёта.')
  const save = panel.getByRole('button', { name: 'Сохранить версию' })
  assert.equal(await save.isDisabled(), true)
  await confirm.check()
  await save.click()
  await panel.getByText('Учебная памятка · v1 · предложен').click()
  await confirm.check()
  await panel.getByRole('button', { name: 'Проверить и утвердить версию' }).click()
  await panel.getByText('Учебная памятка · v1 · проверен').waitFor()
  await panel.getByText('Редактор программы', { exact: true }).click()
  await panel.getByRole('group', { name: 'Прикрепить проверенные версии' }).getByLabel('Учебная памятка v1').check()
  await confirm.check()
  await panel.getByRole('button', { name: 'Создать проект TENDER AGENT' }).click()
  await panel.getByText(/^TENDER AGENT · закупки Казахстана и Самрук-Қазына v1 · проект$/u).locator('xpath=self::summary').click()
  await confirm.check()
  await panel.getByRole('button', { name: 'Утвердить программу' }).click()
  await panel.getByText(/Самрук-Қазына v1 · утверждена/u).locator('xpath=self::summary').waitFor()
  await confirm.check()
  await panel.getByRole('button', { name: 'Запустить этап' }).click()
  await panel.getByText('Результаты', { exact: true }).click()
  await panel.getByText(/Подготовка · завершён · mock/u).click()
  await panel.getByText('Локальный технический прогон.', { exact: true }).first().waitFor()
  assert.equal(db.billing.report(owner.userId).month.costNanos, 0)
  const bounds = await panel.boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height)
  await panel.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.getByLabel('Язык интерфейса').selectOption('kk')
  await button('Агенттер').click()
  await button('Agent Academy').click()
  await panel.getByLabel('Таңдалған әрекетті растаймын').waitFor()
  await panel.getByText('Оқу материалдары', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  console.log('Academy Chromium 1366×768: live registry, local confirmation, versioned material, TENDER program, Mock study, bilingual UI, zero network egress.')
} finally {
  await browser?.close()
  await core.stop()
  await closeTestServer(server)
}
