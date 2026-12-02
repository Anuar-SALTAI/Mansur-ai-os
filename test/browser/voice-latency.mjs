import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { MansurCore } from '../../server/core.ts'
import { integrationApi, staticFiles, HOST } from '../../server/http.ts'
import { Memory } from '../../server/memory.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { VoiceSessionManager } from '../../server/voice/session.ts'
import { defaultVoice } from '../../shared/voice.ts'

const [baselineDist, candidateDist] = process.argv.slice(2)
assert.ok(baselineDist && candidateDist, 'Usage: node test/browser/voice-latency.mjs BASELINE_DIST CANDIDATE_DIST')
const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const browser = await chromium.launch({ executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined })
const count = 5
const uiRefreshMs = 350

async function measure(dist) {
  const memory = new Memory(':memory:')
  const owner = 'local-owner'
  const modelId = 'gpt-6-luna'
  const passphrase = 'synthetic-latency-local-only'
  memory.create(owner, modelId)
  memory.setCloudConsentMode(owner, 'always')
  memory.setVoiceSettings(owner, { ...defaultVoice, enabled: true, autoplay: true })
  const model = {
    async countInput() { return 80 },
    async *stream(_request, accounting) {
      await delay(70)
      accounting.onUsage({ input: 80, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 10, reasoning: 0 })
      yield 'Краткий тестовый ответ.'
    },
  }
  const core = new MansurCore(memory, new ModelRouter(new MockProvider(), [{ id: modelId, client: model, provider: 'openai' }]))
  const voice = new VoiceSessionManager(memory)
  const api = integrationApi({ core: () => core, voice: () => voice, files: staticFiles(dist), password: passphrase })
  api.listen(0, HOST)
  await once(api, 'listening')
  const origin = `http://${HOST}:${api.address().port}`
  const browserContext = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' })
  try {
    await browserContext.addInitScript(() => {
      localStorage.setItem('mansur.graphics', 'lite')
      window.measurement = { gain: null, end: 0, first: 0 }
      const originalPlay = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = function (...args) {
        this.addEventListener('playing', () => {
          window.measurement.first ||= performance.now()
        }, { once: true })
        return originalPlay.call(this, ...args)
      }
      navigator.mediaDevices.getUserMedia = async () => {
        const graph = new AudioContext()
        const oscillator = graph.createOscillator()
        const gain = graph.createGain()
        const destination = graph.createMediaStreamDestination()
        oscillator.connect(gain).connect(destination)
        gain.gain.value = 0.3
        window.measurement.gain = gain
        oscillator.start()
        void graph.resume()
        const track = destination.stream.getAudioTracks()[0]
        const close = track.stop.bind(track)
        let stopped = false
        track.stop = () => {
          close()
          if (stopped) return
          stopped = true
          oscillator.stop()
          void graph.close()
        }
        return destination.stream
      }
    })
    let timing = false
    let syntheses = 0
    await browserContext.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      const method = route.request().method()
      if (timing && method === 'GET' && /\/api\/v1\/(?:settings|conversations)$/.test(url.pathname)) await delay(uiRefreshMs)
      if (method === 'POST' && url.pathname.endsWith('/voice/speak')) syntheses++
      return route.continue()
    })
    const page = await browserContext.newPage()
    await page.goto(origin)
    await page.locator('#local-password').fill(passphrase)
    await page.getByRole('button', { name: 'Войти', exact: true }).click()
    const start = page.getByRole('button', { name: 'Начать живой диалог', exact: true })
    const stop = page.getByRole('button', { name: 'Завершить диалог', exact: true })
    await start.waitFor()
    timing = true
    const values = []
    for (let index = 0; index < count; index++) {
      await page.evaluate(() => { window.measurement.first = 0 })
      await start.click()
      await page.locator('.mansur-compose [data-voice-phase="listening"]').waitFor()
      await page.waitForTimeout(500)
      await page.evaluate(() => {
        window.measurement.end = performance.now()
        window.measurement.gain.gain.value = 0
      })
      await page.waitForFunction(() => window.measurement.first > window.measurement.end)
      values.push(await page.evaluate(() => Math.round(window.measurement.first - window.measurement.end)))
      await stop.click()
    }
    assert.equal(syntheses, count)
    return { ms: values, medianMs: values.slice().sort((a, b) => a - b)[Math.floor(count / 2)] }
  } finally {
    await browserContext.close()
    const closed = once(api, 'close')
    api.close()
    api.closeAllConnections()
    await closed
    await Promise.all([core.stop(), voice.stop()])
    memory.close()
  }
}

try {
  console.log(JSON.stringify({ baseline: await measure(baselineDist), candidate: await measure(candidateDist), uiRefreshMs }))
} finally {
  await browser.close()
}
