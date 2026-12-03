import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { closeTestServer, TestMemory, tempDirectory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
using directory = tempDirectory('mansur-memory-browser-')
using storage = new TestMemory(join(directory.path, 'memory.sqlite'))
const story = 'До весны собираюсь выпустить путеводитель.'
let generations = 0
const provider = {
  async countInput() { return 180 },
  async *stream(request, accounting) {
    generations++
    assert.equal(request.messages.at(-1)?.content, story)
    accounting.onUsage({ input: 160, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 30, reasoning: 0 })
    const candidate = { kind: 'plan', evidence: story, value: 'выпустить путеводитель' }
    yield `Понятно. <mansur-memory>${JSON.stringify([candidate])}</mansur-memory>`
  },
}
const core = new MansurCore(storage, new ModelRouter(new MockProvider(), [{ id: 'gpt-6-luna', provider: 'openai', client: provider }]))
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
    await dialog.getByLabel('Режим долговременной памяти').waitFor()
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
  await page.locator('.mansur-transcript').getByText(/долговременная память отключена/).waitFor()
  await openMemory()
  assert.equal(await dialog.getByLabel('Использовать память в текущем диалоге').isChecked(), false)
  console.log('Memory exclusion persisted for the conversation.')
  await dialog.getByLabel('Использовать память в текущем диалоге').click()
  await dialog.getByText('Разрешения сохранены.', { exact: true }).waitFor()
  await dialogButton('Закрыть').click()
  await send('Біздің жобаларымызды еске түсірші')
  await page.locator('.mansur-transcript').getByText(/Сарыарқа.*Тестілеу/).waitFor()
  assert.equal(await dialog.count(), 0)
  await openMemory()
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
  assert.equal(postedTurns.length, 3)
  await kazakh.getByRole('button', { name: 'Жабу', exact: true }).click()
  await page.locator('select').filter({ has: page.locator('option[value=ru]') }).first().selectOption('ru')
  await openMemory()
  await dialog.getByText('Расскажите о себе', { exact: true }).click()
  await dialog.getByLabel('Рассказ о себе').fill('Меня зовут Айдар. Мой любимый цвет — синий. Я работаю инженером. Я планирую выучить казахский.')
  await dialogButton('Подготовить пакет').click()
  await dialog.getByText('Предложений подготовлено · 4', { exact: true }).waitFor()
  const proposals = dialog.getByRole('region', { name: 'Предложения памяти' })
  await proposals.getByRole('heading').waitFor()
  await proposals.getByRole('button', { name: 'Выбрать обычные записи' }).click()
  await proposals.getByRole('checkbox', { name: 'Имя', exact: true }).check()
  assert.equal(await dialogButton('Подтвердить выбранные').isEnabled(), false)
  await proposals.getByRole('checkbox', { name: 'Подтверждаю выбранные чувствительные записи и изменения' }).check()
  await dialogButton('Подтвердить выбранные').click()
  await dialog.getByText(/^Записей сохранено · 4 · /u).waitFor()
  assert.equal(postedTurns.length, 3)

  await dialog.getByLabel('Режим долговременной памяти').selectOption('auto')
  assert.equal(await dialogButton('Сохранить разрешения').isEnabled(), false)
  await dialog.getByLabel('Разрешаю локальное автоматическое сохранение обычных сведений').check()
  await dialogButton('Сохранить разрешения').click()
  await dialog.getByText('Разрешения сохранены.', { exact: true }).waitFor()
  await dialogButton('Закрыть').click()
  await send('Я люблю играть на домбре.')
  await page.getByText('Сохранено в память · 1', { exact: true }).waitFor()
  await button('Новый диалог').click()
  await send('Какой мой любимый цвет?')
  await page.locator('.mansur-transcript').getByText('Ваш любимый цвет — синий.', { exact: true }).waitFor()
  assert.equal(await dialog.count(), 0)
  await send('Менің сүйікті түсім бұрын көк еді, енді жасыл.')
  await button('Проверить предложения памяти · 1').click()
  await dialog.getByText('Предлагаемое значение · жасыл', { exact: true }).waitFor()
  await dialog.getByRole('checkbox', { name: 'Сүйікті түс', exact: true }).check()
  assert.equal(await dialogButton('Подтвердить выбранные').isEnabled(), false)
  await dialog.getByRole('checkbox', { name: 'Подтверждаю выбранные чувствительные записи и изменения' }).check()
  await dialogButton('Подтвердить выбранные').click()
  await dialog.getByText('Записей сохранено · 1 · Сүйікті түс — жасыл', { exact: true }).waitFor()
  await dialogButton('Закрыть').click()
  await send('Мен балық аулауды ұнатамын')
  await page.getByText('Сохранено в память · 1', { exact: true }).waitFor()
  await button('Новый диалог').click()
  await send('Менің қызығушылықтарым қандай?')
  const interests = page.locator('.mansur-transcript').getByText('Ваши увлечения — рыбалка и музыка.', { exact: true })
    .or(page.locator('.mansur-transcript').getByText('Ваши увлечения — музыка и рыбалка.', { exact: true }))
  await interests.waitFor()
  await send('Какой мой любимый цвет?')
  await page.locator('.mansur-transcript').getByText('Ваш любимый цвет — зелёный.', { exact: true }).waitFor()
  console.log('Confirmed blue-to-green update and cross-dialogue recall of fishing passed.')
  console.log('Onboarding batch, separate sensitive approval, opt-in autosave and direct recall passed.')

  await button('Настройки моделей').click()
  await page.locator('#new-model').selectOption('gpt-6-luna')
  await button('Создать облачный диалог').click()
  await page.locator('.mansur-cloud-notice').waitFor()
  await openMemory()
  await dialog.getByText('Расскажите о себе', { exact: true }).click()
  await dialog.getByLabel('Рассказ о себе').fill(story)
  const postsBeforeHandoff = postedTurns.length
  await dialogButton('Перенести в облачный диалог').click()
  assert.equal(await page.locator('#message').inputValue(), story)
  assert.equal(await button('Отправить').isEnabled(), false)
  assert.equal(generations, 0)
  assert.equal(postedTurns.length, postsBeforeHandoff)
  await page.locator('.mansur-consent input').check()
  await button('Отправить').click()
  await button('Проверить предложения памяти · 1').click()
  await dialog.getByText('Предлагаемое значение · выпустить путеводитель', { exact: true }).waitFor()
  assert.equal(generations, 1)
  console.log('Cloud onboarding handoff remained a draft until text consent and a manual send.')
  assert.deepEqual(crashes, [])
  assert.deepEqual(external, [])
  console.log('1366×768 Chromium: bilingual local commands, project recall across conversations, permissions, edit, JSON export and confirmed deletion')
} finally {
  try {
    await browser?.close()
  } finally {
    try {
      await closeTestServer(http)
    } finally {
      await core.stop()
    }
  }
}
