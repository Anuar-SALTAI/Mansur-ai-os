import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { BackupService } from '../../server/backup/service.ts'
import { TestMemory, tempDirectory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const root = fileURLToPath(new URL('../../', import.meta.url))
const origin = 'http://127.0.0.1:8787'
const login = 'synthetic-browser-local-login'
const phrase = 'synthetic amber notebook backup fixture'
const auth = { Origin: origin, 'Content-Type': 'application/json' }
using directory = tempDirectory('mansur-browser-backup-')
const data = join(directory.path, 'data')
const original = await BackupService.open(data)
let originalConversation
try {
  using db = new TestMemory(original.database)
  originalConversation = db.create('local-owner').id
} finally { await original.close() }

function launch() {
  const child = spawn(process.execPath, ['scripts/start.mjs'], { cwd: root, env: {
    PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR,
    MANSUR_LOCAL_PASSWORD: login, MANSUR_DATA_DIR: data,
  }, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const output = []
  child.stdout.on('data', (chunk) => output.push(String(chunk)))
  child.stderr.on('data', (chunk) => output.push(String(chunk)))
  return { child, exited, output }
}

const processUnderTest = launch()
let browser
try {
  for (let attempt = 0; attempt < 40 && !processUnderTest.output.join('').includes('8787 · mock'); attempt++) {
    await delay(150)
  }
  assert.match(processUnderTest.output.join(''), /8787 · mock/)
  const unauthorized = await fetch(origin + '/api/v1/backup')
  assert.equal(unauthorized.status, 401)
  const crossOrigin = await fetch(origin + '/api/v1/backup', { method: 'POST',
    headers: { ...auth, Origin: 'https://public.example.com' }, body: JSON.stringify({ action: 'report' }) })
  assert.equal(crossOrigin.status, 403)

  browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: ['--disable-3d-apis'] })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' })
  await context.addInitScript(() => localStorage.setItem('mansur.graphics', 'lite'))
  const external = []
  const crashes = []
  await context.route('**/*', (route) => {
    const { origin: target } = new URL(route.request().url())
    if (target === origin) return route.continue()
    external.push(target)
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', (error) => crashes.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.goto(origin)
  await page.locator('#local-password').fill(login)
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  await page.getByLabel('Язык интерфейса').selectOption('kk')
  await button('Модель баптаулары').click()
  await page.getByText('Сақтық көшірме жасау және қалпына келтіру', { exact: true }).click()
  await page.getByRole('region', { name: 'Сақтық көшірме жасау және қалпына келтіру' }).getByLabel('Мұрағаттың құпия тіркесі').waitFor()
  await page.keyboard.press('Escape')
  await page.getByLabel('Интерфейс тілі').selectOption('ru')
  assert.equal(await page.getByText('Резервное копирование и восстановление', { exact: true }).count(), 0)
  await button('Настройки моделей').click()
  await page.getByText('Резервное копирование и восстановление', { exact: true }).click()
  const backup = page.getByRole('region', { name: 'Резервное копирование и восстановление' })
  await backup.getByLabel('Парольная фраза архива').fill(login)
  // The authentication password cannot be reused for backup.
  await button('Разблокировать резервирование').click()
  await backup.getByText('Проверьте выбранные параметры и парольную фразу').waitFor()
  await backup.getByLabel('Парольная фраза архива').fill(phrase)
  await button('Разблокировать резервирование').click()
  await backup.getByText('Резервирование разблокировано до остановки приложения').waitFor()
  await button('Создать резервную копию').click()
  await backup.getByText('Зашифрованная копия создана и проверена.').waitFor()
  const archive = backup.getByLabel('Архив', { exact: true })
  await archive.selectOption({ index: 1 })
  await backup.getByLabel('Парольная фраза архива').fill('incorrect synthetic browser fixture')
  await button('Проверить резервную копию').click()
  await backup.getByText('Неверная фраза или архив повреждён').waitFor()
  await backup.getByLabel('Парольная фраза архива').fill(phrase)
  await button('Проверить резервную копию').click()
  await backup.getByText('Проверен', { exact: true }).waitFor()
  assert.equal(await backup.getByLabel('Парольная фраза архива').inputValue(), '')
  assert.equal(await page.evaluate((value) => Object.values(localStorage).includes(value) || Object.values(sessionStorage).includes(value), phrase), false)
  await backup.getByLabel('Парольная фраза архива').fill(phrase)
  await button('Восстановить данные').click()
  await backup.getByText(/Проверенный архив для восстановления/).waitFor()
  assert.equal(await button('Подтвердить восстановление').isEnabled(), false)
  await backup.getByLabel(/Подтверждаю переключение/).check()
  await button('Подтвердить восстановление').click()
  await backup.getByText(/MANSUR завершит работу для восстановления/).waitFor()
  const stopped = await Promise.race([processUnderTest.exited, delay(15000, null, { ref: false })])
  assert.deepEqual(stopped, { code: 0, signal: null }, processUnderTest.output.join(''))
  assert.match(processUnderTest.output.join(''), /Recovery completed/)
  assert.ok(!processUnderTest.output.join('').includes(phrase))
  assert.deepEqual(external, [])
  assert.deepEqual(crashes, [])

  const restored = await BackupService.open(data)
  try {
    assert.notEqual(restored.database, join(data, 'mansur.sqlite'))
    assert.equal((await restored.report()).locations[0].archives.length, 2)
    using db = new TestMemory(restored.database)
    assert.ok(db.find('local-owner', originalConversation))
    assert.ok(db.billing.recoveryStatus())
  } finally { await restored.close() }
  console.log('Production-loopback backup, auth/origin, bad passphrase, two-step recovery, safety copy and finance hold passed at 1366×768 with no external requests.')
} finally {
  await browser?.close()
  if (processUnderTest.child.exitCode === null) {
    processUnderTest.child.kill('SIGTERM')
    await processUnderTest.exited
  }
}
