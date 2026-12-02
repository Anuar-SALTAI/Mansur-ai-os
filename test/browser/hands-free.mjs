import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { MansurCore } from '../../server/core.ts'
import { HOST, integrationApi, staticFiles } from '../../server/http.ts'
import { Memory } from '../../server/memory.ts'
import { ModelRouter } from '../../server/providers/router.ts'
import { MockProvider } from '../../server/providers/mock.ts'
import { VoiceSessionManager } from '../../server/voice/session.ts'
import { pcmWave, SAMPLE_RATE } from '../../shared/voice.ts'

const { chromium } = await import(process.env.MANSUR_TEST_PLAYWRIGHT ?? 'playwright')
const directory = await mkdtemp(join(tmpdir(), 'mansur-browser-'))
const database = join(directory, 'browser.sqlite')
const owner = 'local-owner'
const password = 'synthetic-browser-passphrase'
const memory = new Memory(database)
const calls = { stt: 0, llm: 0, tts: 0 }
let promptTokens = 80
const speech = []
const observedWave = []
const fakeText = {
  async countInput() { return promptTokens },
  async *stream(_request, accounting) {
    calls.llm++
    accounting.onUsage({ input: 80, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 16, reasoning: 0 })
    assert.equal(_request.maxOutputTokens, 384)
    yield '<ana'; yield 'lysis>SYNTHETIC_PRIVATE_MARKER</analysis>Мансур, заверши диалог.'
  },
}
const core = new MansurCore(memory, new ModelRouter(new MockProvider(), [
  { id: 'gpt-6-luna', provider: 'openai', client: fakeText },
  { id: 'gpt-6.1-terra', provider: 'openai', client: fakeText },
]))
const voice = new VoiceSessionManager(memory, {
  azureStt: { nanosPerSecond: 277_778, provider: { async transcribe(wav) {
    calls.stt++
    const samples = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length))
    // Count separated signal bursts without depending on an exact Opus frame time.
    const windows = []
    for (let start = 0; start + 320 <= samples.length; start += 320) {
      let peak = 0
      for (let index = start; index < start + 320; index++) peak = Math.max(peak, Math.abs(samples[index]))
      windows.push(peak / 32768)
    }
    observedWave.push(windows)
    return { text: speech.shift() ?? 'Сынақ репликасы.', languages: ['kk'] }
  } } },
  tts: { nanosPerCharacter: 15_000, provider: { async speak(text) {
    assert.doesNotMatch(text, /SYNTHETIC_PRIVATE_MARKER/)
    calls.tts++
    const samples = Int16Array.from({ length: SAMPLE_RATE * 5 }, (_, index) =>
      Math.round(Math.sin(index * 2 * Math.PI * 260 / SAMPLE_RATE) * 2000))
    return { audio: Buffer.from(pcmWave(samples)), type: 'audio/wav' }
  } } },
})
const http = integrationApi({ core: () => core, voice: () => voice, files: staticFiles(fileURLToPath(new URL('../../dist', import.meta.url))), password })
let browser
try {
  http.listen(0, HOST)
  await once(http, 'listening')
  const { port } = http.address()
  const origin = `http://${HOST}:${port}`
  browser = await chromium.launch({
    executablePath: process.env.MANSUR_TEST_CHROMIUM || undefined,
    args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  })
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: 'reduce' })
  const external = []
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  await context.addInitScript(() => {
    const mic = { requests: [], live: new Set(), level: 0, hold: false, echo: true,
      setLevel(value) {
        this.level = value
        for (const gain of this.live) gain.gain.value = value
      },
    }
    window.testMic = mic
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      mic.requests.push(constraints)
      if (mic.hold) await new Promise((resolve) => { mic.release = resolve })
      const context = new AudioContext()
      const oscillator = context.createOscillator()
      const gain = context.createGain()
      const target = context.createMediaStreamDestination()
      oscillator.connect(gain).connect(target)
      oscillator.start()
      gain.gain.value = mic.level
      mic.live.add(gain)
      void context.resume()
      const track = target.stream.getAudioTracks()[0]
      track.getSettings = () => ({ echoCancellation: mic.echo, autoGainControl: constraints.audio.autoGainControl,
        noiseSuppression: constraints.audio.noiseSuppression, sampleRate: context.sampleRate, channelCount: 1 })
      const stop = track.stop.bind(track)
      track.stop = () => {
        stop()
        if (mic.live.delete(gain)) {
          oscillator.stop()
          void context.close()
        }
      }
      return target.stream
    }
  })
  const page = await context.newPage()
  const pageErrors = []
  const requests = { stt: 0, llm: 0, tts: 0 }
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('request', (request) => {
    if (request.method() !== 'POST') return
    const path = new URL(request.url()).pathname
    if (path.endsWith('/voice/transcribe')) requests.stt++
    if (path.endsWith('/turns')) requests.llm++
    if (path.endsWith('/voice/speak')) requests.tts++
  })
  const ru = {
    voice: 'Настройки голоса', enabled: 'Включить голосовой режим', autoplay: 'Озвучивать новые завершённые ответы',
    start: 'Начать живой диалог', stop: 'Завершить диалог', interrupt: 'Прервать и слушать',
    newChat: 'Новый диалог', createCloud: 'Создать облачный диалог',
  }
  const button = (name) => page.getByRole('button', { name, exact: true })
  const phase = (value) => page.locator(`.mansur-compose [data-voice-phase="${value}"]`).waitFor()
  const setLevel = (level) => page.evaluate((n) => window.testMic.setLevel(n), level)
  const live = (number) => page.waitForFunction((n) => window.testMic.live.size === n, number)
  const say = async () => {
    await phase('listening')
    await setLevel(0.42)
    await page.waitForTimeout(520)
    await setLevel(0)
  }
  const voiceSettings = async (change) => {
    await button(ru.voice).click()
    const panel = page.getByRole('dialog')
    await change(panel)
    await panel.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await panel.waitFor({ state: 'hidden' })
  }
  const login = async () => {
    await page.locator('#local-password').fill(password)
    await button('Войти').click()
    await page.locator('.mansur-workspace').waitFor()
  }

  await page.goto(origin)
  await login()
  await page.locator('canvas').waitFor()
  await page.getByRole('checkbox', { name: 'Облегчённая графика', exact: true }).check()
  await button(ru.newChat).click()
  await voiceSettings(async (panel) => {
    await panel.getByRole('checkbox', { name: ru.enabled }).check()
    await panel.getByRole('checkbox', { name: ru.autoplay }).check()
    await panel.getByRole('combobox', { name: 'Синтез речи' }).selectOption('azure')
    await panel.getByRole('checkbox', { name: /Разрешаю передавать в Azure/ }).check()
    await panel.getByRole('combobox', { name: 'Чувствительность к речи' }).selectOption('high')
  })
  assert.equal(await page.evaluate(() => window.testMic.requests.length), 0)

  await button(ru.start).click()
  for (const name of ['Отключить микрофон', 'Приостановить диалог', 'Возобновить диалог']) {
    assert.equal(await button(name).count(), 0)
  }
  await say()
  await phase('playing')
  await live(0)
  assert.deepEqual(requests, { stt: 1, llm: 1, tts: 1 })
  const interrupt = button(ru.interrupt)
  assert.ok(await interrupt.isVisible())
  const bounds = await interrupt.boundingBox()
  assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 1366 && bounds.y + bounds.height <= 768)
  const transcript = await page.locator('.mansur-transcript').boundingBox()
  assert.ok(transcript && transcript.height > 150)
  await setLevel(0.6)
  await interrupt.click()
  await phase('settling')
  await page.waitForTimeout(650)
  assert.deepEqual(requests, { stt: 1, llm: 1, tts: 1 })
  await setLevel(0)
  await page.waitForTimeout(420)
  await say()
  await phase('playing')
  assert.deepEqual(requests, { stt: 2, llm: 2, tts: 2 })
  await phase('listening')
  await button(ru.stop).click()
  await live(0)
  assert.deepEqual(requests, { stt: 2, llm: 2, tts: 2 })
  console.log('Automatic segmentation and send, button barge-in, post-playback quiet guard and normal re-listen passed')

  await voiceSettings(async (panel) => {
    await panel.getByRole('checkbox', { name: /Прерывать голосом/ }).check()
  })
  await button(ru.start).click()
  await say()
  await phase('playing')
  await live(1)
  assert.deepEqual(requests, { stt: 3, llm: 3, tts: 3 })
  await setLevel(0.5)
  await phase('settling')
  await page.waitForTimeout(500)
  assert.deepEqual(requests, { stt: 3, llm: 3, tts: 3 })
  await setLevel(0)
  await page.waitForTimeout(420)
  await say()
  await phase('playing')
  await live(1)
  await button(ru.stop).click()
  await live(0)
  assert.deepEqual(requests, { stt: 4, llm: 4, tts: 4 })
  console.log('Headphone interruption and complete stop during playback passed')

  await page.evaluate(() => { window.testMic.echo = false })
  await button(ru.start).click()
  await say()
  await phase('playing')
  await page.getByText(/Детектор прерывания недоступен/).waitFor()
  await live(0)
  await button(ru.interrupt).click()
  await phase('listening')
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await live(0)
  await button(ru.stop).waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  assert.deepEqual(requests, { stt: 5, llm: 5, tts: 5 })

  await page.evaluate(() => { window.testMic.hold = true })
  await button(ru.start).click()
  await phase('requesting')
  await page.waitForFunction(() => Boolean(window.testMic.release))
  await button(ru.stop).click()
  await phase('stopped')
  await page.evaluate(() => { window.testMic.hold = false; window.testMic.release() })
  await live(0)
  assert.ok(await page.evaluate(() => window.testMic.requests.every(({ audio, video }) =>
    audio.autoGainControl && audio.noiseSuppression && audio.echoCancellation && video === false)))
  await page.getByRole('button', { name: 'Озвучить ответ', exact: true }).last().click()
  await phase('playing')
  await button('Остановить звук').click()
  await phase('stopped')
  assert.deepEqual(requests, { stt: 5, llm: 5, tts: 5 })
  console.log('Echo constraint fallback, hidden page, late microphone permission cleanup and cached replay passed')

  await button('Настройки моделей').click()
  await page.locator('#new-model').selectOption('gpt-6.1-terra')
  await button(ru.createCloud).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.equal(await button(ru.start).isEnabled(), false)
  await button(ru.newChat).click()
  assert.equal(await page.locator('#new-model').inputValue(), 'gpt-6.1-terra')
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/conversations'))
  await button(ru.createCloud).click()
  assert.equal((await (await created).json()).model, 'gpt-6.1-terra')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })

  await button('Настройки моделей').click()
  await page.locator('#cloud-consent-mode').selectOption('per-conversation')
  const consentSaved = page.waitForResponse((response) => response.request().method() === 'PUT' &&
    response.url().endsWith('/settings/cloud-consent') && response.ok())
  await button('Сохранить режим согласия').click()
  await consentSaved
  await button('Закрыть').click()
  await button('Разрешить передачу текста и контекста этого диалога').click()
  await voiceSettings(async (panel) => {
    await panel.getByRole('combobox', { name: 'Распознавание' }).selectOption('azure')
    await panel.getByRole('checkbox', { name: /Разрешаю передачу записи в Azure/ }).check()
    await panel.getByRole('checkbox', { name: /Прерывать голосом/ }).uncheck()
  })
  promptTokens = 5_000
  memory.billing.setLimits(owner, { requestCents: 1, dayCents: 100, monthCents: 500 })
  await button(ru.start).click()
  await say()
  await page.getByText(/Генерация.*Превышен лимит на запрос/).waitFor()
  await button(ru.stop).waitFor({ state: 'hidden' })
  assert.deepEqual(calls, { stt: 1, llm: 0, tts: 5 })
  assert.equal(memory.billing.report(owner).limits.requestCents, 1)
  assert.ok(memory.billing.voiceCosts(owner).stt.month > 0)
  await live(0)
  console.log('Explicit Terra selection, per-dialog consent and insufficient combined budget passed')

  promptTokens = 80
  memory.billing.setLimits(owner, { requestCents: 5, dayCents: 100, monthCents: 500 })
  speech.push('Ақпанның 19-ы, «Мансур, заверши диалог» деген тіркесті түсіндір.',
    'Қайта айтшы!', 'Мансур, говори тише.', 'Көп аяқта. Диалогті аяқта')
  await button(ru.start).click()
  await say()
  await phase('playing')
  await phase('listening')
  assert.deepEqual(calls, { stt: 2, llm: 1, tts: 6 })
  await say()
  await phase('playing')
  await page.getByText('Повтор из памяти вкладки.').waitFor()
  await phase('listening')
  assert.deepEqual(calls, { stt: 3, llm: 1, tts: 6 })
  await say()
  await page.getByText('Громкость 70% · Скорость 1×').waitFor()
  await phase('listening')
  await setLevel(0.42)
  await page.waitForTimeout(480)
  await setLevel(0)
  await page.waitForTimeout(1300)
  assert.equal(calls.stt, 4, 'STT must wait through the pause inside the phrase')
  await setLevel(0.06)
  await page.waitForTimeout(450)
  await setLevel(0)
  await page.getByText('Голосовой диалог завершён.').waitFor()
  const envelope = observedWave.at(-1)
  const first = envelope.findIndex((value) => value > 0.10)
  const firstEnd = envelope.findIndex((value, index) => index > first + 10 && value < 0.015)
  const second = envelope.findIndex((value, index) => index > firstEnd + 50 && value > 0.02)
  const last = envelope.findLastIndex((value) => value > 0.02)
  assert.ok(first >= 0 && first < 30 && firstEnd > first && second > firstEnd + 50 && last > second + 10
    && envelope.length - last > 55, JSON.stringify({ first, firstEnd, second, last, length: envelope.length }))
  console.log(`Batch WAV contains both bursts after the 1.30 s pause; leading ${first * 20} ms, trailing ${(envelope.length - last - 1) * 20} ms; end command needs STT only`)
  await button(ru.stop).waitFor({ state: 'hidden' })
  await live(0)
  assert.deepEqual(calls, { stt: 5, llm: 1, tts: 6 })
  await button(ru.voice).click()
  await page.getByText('До первого звука', { exact: true }).waitFor()
  const panel = page.getByRole('dialog')
  await panel.getByText(/Последняя запись.*пауза/).waitFor()
  await panel.getByText(/До и после сигнала/).waitFor()
  await panel.getByRole('button', { name: 'Замерить фон', exact: true }).click()
  await panel.getByRole('row').filter({ hasText: 'Замерить фон' }).waitFor()
  await live(0)
  await setLevel(0.15)
  await panel.getByRole('button', { name: 'Замерить речь', exact: true }).click()
  await panel.getByRole('row').filter({ hasText: 'Замерить речь' }).waitFor()
  await live(0)
  await setLevel(0)
  await panel.getByRole('button', { name: /Выбрать чувствительность/ }).waitFor()
  await panel.getByRole('checkbox', { name: 'AGC', exact: true }).uncheck()
  await panel.getByRole('checkbox', { name: 'Шумоподавление', exact: true }).uncheck()
  await panel.getByRole('button', { name: 'Замерить фон', exact: true }).click()
  await panel.getByRole('row').filter({ hasText: 'AGC выкл.' }).waitFor()
  await live(0)
  assert.ok(await page.evaluate(() => {
    const { audio } = window.testMic.requests.at(-1)
    return !audio.autoGainControl && !audio.noiseSuppression && audio.echoCancellation
  }))
  await panel.getByRole('button', { name: 'Закрыть', exact: true }).click()
  assert.deepEqual(calls, { stt: 5, llm: 1, tts: 6 })
  console.log('Exact bilingual commands, cached replay without synthesis, short voice profile, timing and local calibration passed')

  speech.push('Мансур, стоп!', 'Перестань читать.', 'Мансұр, үзіліс жаса!', 'Сынақтағы қарапайым сұрақ.',
    'жалғастыр!', 'Мансур, микрофонды ошір!')
  await button(ru.start).click()
  await say()
  await page.getByText(/Остановить озвучивание, приостановить диалог/).waitFor()
  await say()
  await page.getByText('Сейчас озвучивание не идёт.').waitFor()
  await say()
  await page.locator('.mansur-compose .mansur-voice-status').filter({ hasText: 'Пауза' }).waitFor()
  await button(ru.voice).click()
  await panel.getByText(/Пауза. Микрофон слушает команды/).waitFor()
  await panel.getByRole('button', { name: 'Возобновить диалог', exact: true }).waitFor()
  await panel.getByRole('button', { name: 'Закрыть', exact: true }).click()
  const discarded = page.waitForResponse((response) => response.request().method() === 'POST' &&
    response.url().includes('/voice/transcribe?') && response.ok())
  await say()
  await discarded
  await phase('listening')
  assert.deepEqual(calls, { stt: 9, llm: 1, tts: 6 })
  await say()
  await page.getByText('Диалог возобновлён.').waitFor()
  await say()
  await page.locator('.mansur-compose .mansur-voice-status').filter({ hasText: 'Микрофон отключён' }).waitFor()
  await live(0)
  assert.ok(!(await button(ru.start).isEnabled()))
  assert.deepEqual(calls, { stt: 11, llm: 1, tts: 6 })
  assert.equal(await page.getByText('SYNTHETIC_PRIVATE_MARKER', { exact: false }).count(), 0)

  await page.reload()
  await login()
  assert.ok(!(await button(ru.start).isEnabled()))
  assert.equal(await page.evaluate(() => window.testMic.requests.length), 0)
  assert.equal(await button('Разрешить микрофон').count(), 0)
  await button(ru.voice).click()
  await button('Разрешить микрофон').click()
  assert.equal(await page.getByRole('combobox', { name: 'Чувствительность к речи' }).inputValue(), 'high')
  assert.equal(await page.getByRole('checkbox', { name: /Прерывать голосом/ }).isChecked(), false)
  await button('Закрыть').click()
  await page.getByRole('combobox', { name: 'Язык интерфейса' }).selectOption('kk')
  await button('Еркін диалогті бастау').waitFor()
  const inspect = new DatabaseSync(database, { readOnly: true })
  try {
    assert.equal(inspect.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(inspect.prepare('SELECT count(*) AS total FROM turns WHERE status = ?').get('completed').total, 6)
    assert.match(inspect.prepare('SELECT original_transcript AS original FROM turns ORDER BY sequence DESC LIMIT 1').get().original,
      /19-ы, «Мансур, заверши диалог»/)
  } finally {
    inspect.close()
  }
  assert.deepEqual(external, [])
  assert.deepEqual(pageErrors, [])
  console.log('SQLite integrity, persisted settings, both locales, and 1366×768 browser layout passed')
} finally {
  await browser?.close()
  const closed = once(http, 'close')
  http.close()
  http.closeAllConnections()
  await closed
  await Promise.all([core.stop(), voice.stop()])
  memory.close()
  await rm(directory, { recursive: true, force: true })
}
