import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { Memory } from '../../server/memory.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { MockProvider } from '../../server/providers/mock.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const directory = await mkdtemp(join(tmpdir(), 'mansur-memory-browser-'))
const storage = new Memory(join(directory, 'memory.sqlite'))
const core = new MansurCore(storage, new ModelRouter(new MockProvider()))
const passphrase = 'synthetic-memory-browser-fixture'
const http = integrationApi({ core: () => core, files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))), password: passphrase })
let browser
try {
  http.listen(0, HOST)
  await once(http, 'listening')
  const origin = `http://${HOST}:${http.address().port}`
  browser = await chromium.launch({
    executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: ['--disable-3d-apis'],
  })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce', acceptDownloads: true })
  await context.addInitScript(() => localStorage.setItem('mansur.graphics', 'lite'))
  const external = []
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  const page = await context.newPage()
  const crashes = []
  const postedTurns = []
  page.on('pageerror', (error) => crashes.push(error.message))
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/turns')) postedTurns.push(request.postDataJSON().text)
  })
  const dialog = page.getByRole('dialog', { name: 'Долговременная память' })
  const button = (text) => page.getByRole('button', { name: text, exact: true })
  const dialogButton = (text) => dialog.getByRole('button', { name: text, exact: true })
  const openMemory = async () => {
    await button('Новый диалог').and(page.locator('button:enabled')).waitFor()
    await button('Настройки моделей').click()
    await button('Долговременная память').click()
    await dialog.getByLabel('Использовать долговременную память в диалогах').waitFor()
  }
  const send = async (message, name = 'Отправить') => {
    await page.locator('#message').fill(message)
    await button(name).click()
  }

  await page.goto(origin)
  await page.locator('#local-password').fill(passphrase)
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  assert.equal(await button('Долговременная память').count(), 0)
  await button('Новый диалог').click()
  await send('Мансұр, есте сақта: соңғы шешім SQLite.')
  await dialog.getByLabel('Содержание', { exact: true }).waitFor()
  assert.equal(await dialog.getByLabel('Содержание', { exact: true }).inputValue(), 'соңғы шешім SQLite.')
  assert.equal(postedTurns.length, 0)
  console.log('Bilingual remember command opened a local draft without starting generation.')
  await dialog.getByLabel('Категория', { exact: true }).first().selectOption('projects')
  await dialog.getByLabel('Название', { exact: true }).fill('Сарыарқа')
  await dialog.getByLabel('Цель', { exact: true }).fill('Ақпаратты реттеу')
  await dialog.getByLabel('Текущий этап', { exact: true }).fill('Тестілеу')
  await dialog.getByLabel('Следующие действия', { exact: true }).fill('Құжатты тексеру')
  assert.equal(await dialogButton('Сохранить запись').isEnabled(), false)
  await dialog.getByLabel('Проверил запись и подтверждаю сохранение').check()
  await dialogButton('Сохранить запись').click()
  await dialog.getByText('Запись сохранена.', { exact: true }).waitFor()
  await dialog.getByRole('heading', { name: 'Сарыарқа' }).waitFor()
  const bounds = await dialog.boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 1366 && bounds.y + bounds.height <= 768)
  await dialogButton('Закрыть').click()

  await button('Новый диалог').click()
  await send('Сарыарқа жобасын жалғастырайық.')
  await page.locator('.mansur-transcript').getByText(/Құжатты тексеру/).waitFor()
  await page.locator('#message').waitFor()
  assert.deepEqual(postedTurns, ['Сарыарқа жобасын жалғастырайық.'])
  console.log('Confirmed project matched in a new conversation.')
  await openMemory()
  await dialog.getByLabel('Использовать память в текущем диалоге').click()
  await dialog.getByText('Разрешения сохранены.', { exact: true }).waitFor()
  await dialog.getByLabel('Разрешить облачной модели использовать отмеченные записи').check()
  assert.equal(await dialogButton('Сохранить разрешения').isEnabled(), false)
  await dialog.getByLabel('Я разрешаю передавать отмеченные записи облачной модели', { exact: false }).check()
  await dialogButton('Сохранить разрешения').click()
  await dialog.getByText('Разрешения сохранены.', { exact: true }).waitFor()
  await dialogButton('Закрыть').click()
  await send('Сарыарқа жобасы қандай кезеңде?')
  await page.locator('.mansur-transcript').getByText(/жергілікті сынақ режимі/).waitFor()
  await openMemory()
  assert.equal(await dialog.getByLabel('Использовать память в текущем диалоге').isChecked(), false)
  console.log('Memory exclusion persisted for the conversation.')
  await dialog.getByLabel('Использовать память в текущем диалоге').click()
  await dialog.getByText('Разрешения сохранены.', { exact: true }).waitFor()
  await dialogButton('Закрыть').click()
  await send('Біздің жобаларымызды еске түсірші')
  await dialog.getByRole('heading', { name: 'Сарыарқа' }).waitFor()
  await dialogButton('Изменить').click()
  await dialog.getByLabel('Текущий этап', { exact: true }).fill('Ревью')
  await dialog.getByLabel('Проверил запись и подтверждаю сохранение').check()
  await dialogButton('Сохранить запись').click()
  await dialog.getByText('Запись сохранена.', { exact: true }).waitFor()

  console.log('Project edit persisted. Checking JSON export.')
  const download = page.waitForEvent('download', { timeout: 15_000 })
  await dialogButton('Скачать записи JSON').click()
  const result = await download
  const snapshot = JSON.parse(await readFile(await result.path(), 'utf8'))
  assert.equal(result.suggestedFilename(), 'mansur-memory.json')
  assert.equal(snapshot.entries[0].project.stage, 'Ревью')
  assert.equal(snapshot.entries[0].source.kind, 'conversation')
  console.log('Validated JSON export and provenance.')
  await dialogButton('Закрыть').click()
  await page.getByRole('combobox', { name: 'Язык интерфейса' }).selectOption('kk')
  await page.locator('#message').fill('Осы ақпаратты ұмыт')
  await page.locator('form.mansur-compose button[type=submit]').click()
  const kazakh = page.getByRole('dialog', { name: 'Ұзақ мерзімді жад' })
  await kazakh.getByText('Өшіретін жазбаны таңдаңыз.', { exact: true }).waitFor()
  await kazakh.getByRole('button', { exact: true, name: 'Өшіру' }).click()
  assert.equal(await kazakh.getByRole('button', { exact: true, name: 'Жазбаны өшіру' }).isEnabled(), false)
  await kazakh.getByLabel('Осы жазбаны өшіруді растаймын').check()
  await kazakh.getByRole('button', { exact: true, name: 'Жазбаны өшіру' }).click()
  await kazakh.getByText('Жазба өшірілді.', { exact: true }).waitFor()
  await kazakh.getByText('Жазба жоқ.', { exact: true }).waitFor()
  assert.equal(postedTurns.length, 2)
  assert.deepEqual(crashes, [])
  assert.deepEqual(external, [])
  console.log('1366×768 Chromium: bilingual local commands, project recall across conversations, permissions, edit, JSON export and confirmed deletion')
} finally {
  await browser?.close()
  const closed = once(http, 'close')
  http.close()
  http.closeAllConnections()
  await closed
  await core.stop()
  storage.close()
  await rm(directory, { recursive: true, force: true })
}
