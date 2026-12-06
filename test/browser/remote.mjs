import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:https'
import { fileURLToPath } from 'node:url'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { RemoteGateway, remoteOrigin } from '../../server/remote/gateway.ts'
import { VoiceSessionManager } from '../../server/voice/session.ts'
import { remoteDefaults } from '../../shared/remote.ts'
import { defaultVoice } from '../../shared/voice.ts'
import { closeTestServer, TestMemory } from '../fixtures/resources.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const inputs = [process.env.MANSUR_TEST_TLS_CERT, process.env.MANSUR_TEST_TLS_KEY]
if (!inputs.every(Boolean)) throw new Error('Provide an ephemeral fixture certificate and key for gateway.home.arpa')
const [cert, key] = await Promise.all(inputs.map((file) => readFile(file)))
const hostname = 'gateway.home.arpa'
const passphrase = 'synthetic mobile browser fixture passphrase'
const owner = { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' }
using db = new TestMemory(':memory:')
const core = new MansurCore(db, new ModelRouter(new MockProvider()))
const voice = new VoiceSessionManager(db, {})
db.setVoiceSettings(owner.userId, { ...defaultVoice, enabled: true })
core.create(owner)
let gateway
const backend = integrationApi({ core: () => core, voice: () => voice, password: passphrase, gateway: () => gateway, remote: true,
  files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))) })
const tls = createServer({ cert, key }, (incoming, response) => {
  const upstream = request({ hostname: HOST, port: backend.address().port, method: incoming.method, path: incoming.url,
    headers: { ...incoming.headers, 'x-forwarded-proto': 'https' } }, (result) => {
    response.writeHead(result.statusCode, result.headers)
    result.pipe(response)
  })
  upstream.on('error', () => response.destroy())
  incoming.pipe(upstream)
})
let browser
try {
  backend.listen(0, HOST)
  await once(backend, 'listening')
  tls.listen(0, HOST)
  await once(tls, 'listening')
  const address = 'https://' + hostname + ':' + tls.address().port
  gateway = new RemoteGateway(db, passphrase, remoteOrigin(address))
  const claim = gateway.manage({ action: 'pair', password: passphrase, pairing: {
    channel: 'android', label: 'Synthetic phone', flags: { ...remoteDefaults, voice: true },
  } })
  browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined, args: [
    '--disable-3d-apis', '--no-proxy-server', '--host-resolver-rules=MAP gateway.home.arpa 127.0.0.1',
  ] })
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    isMobile: true, hasTouch: true, reducedMotion: 'reduce', ignoreHTTPSErrors: true })
  const external = []
  const crashes = []
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === address) return route.continue()
    external.push(route.request().url()); return route.abort()
  })
  await context.addInitScript(() => {
    localStorage.setItem('mansur.graphics', 'lite')
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
      const engine = new AudioContext()
      const tone = engine.createOscillator()
      const target = engine.createMediaStreamDestination()
      tone.connect(target)
      tone.start()
      await engine.resume()
      const track = target.stream.getAudioTracks()[0]
      const stop = track.stop.bind(track)
      let stopped = false
      track.stop = () => {
        if (stopped) return
        stopped = true
        stop()
        tone.stop()
        void engine.close()
      }
      return target.stream
    } })
  })
  const page = await context.newPage()
  page.on('pageerror', (error) => crashes.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  await page.goto(address)
  await page.getByLabel('Одноразовый код').fill('invalid fixture')
  await button('Войти').click()
  await page.getByRole('alert').waitFor()
  await page.getByLabel('Одноразовый код').fill(claim.code)
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  const cookies = await context.cookies(address)
  const credential = cookies.find(({ name }) => name === '__Host-mansur-device')
  assert.ok(credential?.secure && credential.httpOnly && credential.sameSite === 'Strict')
  assert.equal(await page.evaluate(() => document.cookie.includes('mansur-device')), false)
  await button('История').click()
  await page.getByRole('navigation', { name: 'История' }).waitFor()
  await button('История').click()
  await page.locator('#message').fill('Привет, Мансур')
  await button('Отправить').click()
  await page.locator('.mansur-transcript').getByText(/Запрос принят/).waitFor()
  await button('Записать голос').click()
  await button('Распознать запись').waitFor()
  await page.waitForTimeout(700)
  await button('Распознать запись').click()
  await page.waitForFunction(() => document.querySelector('#message')?.value)
  await button('Отправить').click()
  await page.locator('.mansur-turn').nth(1).getByText(/Запрос принят|Сұрауыңыз қабылданды/).waitFor()
  await page.locator('.mansur-turn').nth(1).getByRole('button', { name: 'Озвучить ответ' }).click()
  await button('Задачи').click()
  const tasks = page.getByRole('dialog', { name: 'Задачи' })
  await tasks.getByRole('button', { name: 'Новое расписание' }).waitFor()
  const bounds = await tasks.boundingBox()
  assert.ok(bounds && bounds.width <= 390 && bounds.x >= 0)
  await tasks.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await button('Агенты').click()
  const agents = page.getByRole('dialog', { name: 'Агенты' })
  await agents.getByRole('button', { name: 'Аварийная остановка агентов' }).waitFor()
  await agents.getByRole('button', { name: 'Agent Factory', exact: true }).click()
  const factory = page.getByRole('dialog', { name: 'Agent Factory' })
  await factory.getByLabel('Предложить специализацию').fill('Учебный аналитик из Android')
  await factory.getByRole('button', { name: 'Создать предложение', exact: true }).click()
  await factory.getByText('Сохранено в Agent Factory.', { exact: true }).waitFor()
  assert.equal(await factory.getByRole('button', { name: 'Утвердить паспорт' }).count(), 0)
  const factoryBounds = await factory.boundingBox()
  assert.ok(factoryBounds && factoryBounds.width <= 390 && factoryBounds.x >= 0)
  await factory.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await button('Настройки моделей').click()
  const settings = page.getByRole('dialog', { name: 'Настройки моделей' })
  await settings.getByText('Учтено за месяц').waitFor()
  assert.equal(await settings.getByRole('button', { name: 'Удалённый доступ' }).count(), 0)
  await settings.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await page.reload()
  await button('Войти').click()
  await page.locator('.mansur-workspace').waitFor()
  const id = gateway.view().devices[0].id
  gateway.manage({ action: 'revoke', id, password: passphrase })
  await page.locator('#message').fill('Отозванное устройство')
  await button('Отправить').click()
  await page.getByLabel('Одноразовый код').waitFor()
  assert.deepEqual(external, [])
  assert.deepEqual(crashes, [])
  console.log('Chromium mobile 390×844 over fixture HTTPS: one-use pairing, secure cookie, history, text and artificial-mic speech, panels, Android factory proposal, trusted reconnect and revocation passed.')
} finally {
  await browser?.close()
  await core.stop()
  await Promise.all([closeTestServer(tls), closeTestServer(backend)])
}
