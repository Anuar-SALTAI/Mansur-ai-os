import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { defaultVoice, pcmWave, SAMPLE_RATE } from '../shared/voice.ts'
import type { Principal } from '../server/access.ts'
import { Memory } from '../server/memory.ts'
import { AzureTranscription } from '../server/voice/azure-stt.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import { hourlyRate, elevenCharacterRate } from '../server/voice/tariffs.ts'

const principal: Principal = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' }
const signal = new AbortController().signal
const wav = () => Buffer.from(pcmWave(new Int16Array(SAMPLE_RATE)))

test('Azure STT sends one WAV with a pinned region and explicit language', async () => {
  let count = 0
  const provider = new AzureTranscription('synthetic-test-key', async (url, init) => {
    count++
    assert.match(String(url), /^https:\/\/eastus\.stt\.speech\.microsoft\.com\/speech\/recognition\/conversation\/cognitiveservices\/v1\?language=(kk-KZ|ru-RU)&format=simple$/)
    assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('Ocp-Apim-Subscription-Key'), 'synthetic-test-key')
    assert.equal(new Headers(init?.headers).get('Content-Type'), 'audio/wav; codecs=audio/pcm; samplerate=16000')
    assert.ok(init?.body instanceof Uint8Array)
    assert.equal(init.body.length, wav().length)
    return Response.json({ RecognitionStatus: 'Success', DisplayText: 'Сәлем!' })
  })
  assert.deepEqual(await provider.transcribe(wav(), 'kk', signal), { text: 'Сәлем!', languages: ['kk'] })
  assert.deepEqual(await provider.transcribe(wav(), 'ru', signal), { text: 'Сәлем!', languages: ['ru'] })
  await assert.rejects(provider.transcribe(wav(), 'auto', signal), { code: 'invalid_request' })
  assert.equal(count, 2)
  const silence = new AzureTranscription('synthetic-test-key', async () => Response.json({ RecognitionStatus: 'NoMatch' }))
  assert.deepEqual(await silence.transcribe(wav(), 'kk', signal), { text: '', languages: [] })
  const refused = new AzureTranscription('synthetic-test-key', async () => new Response(null, { status: 429 }))
  await assert.rejects(refused.transcribe(wav(), 'kk', signal), { code: 'provider_rate_limit', rejected: true })
})

test('new providers do not inherit previous consent, switch explicitly and use the same budget', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const thread = memory.create(principal.userId, 'mock').id
  const rate = hourlyRate('1')!
  assert.equal(hourlyRate('0'), undefined)
  assert.equal(elevenCharacterRate('199'), undefined)
  assert.equal(elevenCharacterRate('200'), 200_000)
  let azureCalls = 0
  let elevenCalls = 0
  let speechCalls = 0
  const manager = new VoiceSessionManager(memory, {
    azureStt: { nanosPerSecond: rate, provider: { async transcribe() {
      azureCalls++
      return { text: 'Azure', languages: ['kk'] }
    } } },
    elevenStt: { nanosPerSecond: rate, provider: { async transcribe() {
      elevenCalls++
      return { text: 'ElevenLabs', languages: ['ru'] }
    } } },
    elevenTts: { nanosPerCharacter: 200_000, provider: { async speak() {
      speechCalls++
      return { audio: wav(), type: 'audio/wav' }
    } } },
  })
  const old = { ...defaultVoice, enabled: true, audioConsent: true, synthesisConsent: true, stt: 'azure', language: 'kk' } as const
  manager.update(principal, old)
  await assert.rejects(manager.transcribe(principal, thread, randomUUID(), wav(), signal), { code: 'voice_consent' })
  assert.equal(azureCalls, 0)
  assert.throws(() => manager.update(principal, { ...old, language: 'auto' }), { code: 'invalid_request' })
  manager.update(principal, { ...old, azureAudioConsent: true })
  assert.equal((await manager.transcribe(principal, thread, randomUUID(), wav(), signal)).text, 'Azure')
  const eleven = { ...old, azureAudioConsent: true, stt: 'elevenlabs', tts: 'elevenlabs', language: 'auto' } as const
  manager.update(principal, eleven)
  await assert.rejects(manager.transcribe(principal, thread, randomUUID(), wav(), signal), { code: 'voice_consent' })
  await assert.rejects(manager.speak(principal, randomUUID(), undefined, 'kk', signal), { code: 'voice_consent' })
  manager.update(principal, { ...eleven, elevenAudioConsent: true, elevenSynthesisConsent: true })
  assert.equal((await manager.transcribe(principal, thread, randomUUID(), wav(), signal)).text, 'ElevenLabs')
  await manager.speak(principal, randomUUID(), undefined, 'kk', signal)
  assert.equal(azureCalls, 1)
  assert.equal(elevenCalls, 1)
  assert.equal(speechCalls, 1)
  const report = manager.report(principal)
  assert.equal(report.costs.stt.month, rate * 2)
  assert.ok(report.costs.tts.month > 0)
  assert.equal(report.available.elevenTts, true)
  memory.billing.setLimits(principal.userId, { requestCents: 1, dayCents: 100, monthCents: 500 })
  await assert.rejects(manager.speak(principal, randomUUID(), undefined, 'kk', signal), { code: 'budget_limit' })
  assert.equal(speechCalls, 1)
})

test('no-match keeps the known STT estimate and never produces a sendable session', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const thread = memory.create(principal.userId, 'mock').id
  const rate = hourlyRate('1')!
  let requests = 0
  const manager = new VoiceSessionManager(memory, {
    azureStt: { nanosPerSecond: rate, provider: { async transcribe() {
      requests++
      return { text: '', languages: [] }
    } } },
  })
  manager.update(principal, { ...defaultVoice, enabled: true, stt: 'azure', language: 'kk', azureAudioConsent: true })
  const operation = randomUUID()
  await assert.rejects(manager.transcribe(principal, thread, operation, wav(), signal), { code: 'voice_empty' })
  assert.throws(() => memory.requireVoiceSession(principal.userId, thread, operation), { code: 'voice_session' })
  assert.equal(manager.report(principal).costs.stt.month, rate)
  assert.equal(manager.report(principal).costs.stt.reserved, 0)
  await assert.rejects(manager.transcribe(principal, thread, operation, wav(), signal), { code: 'conflict' })
  assert.equal(requests, 1)
})

test('an invalid ceiling blocks speech recognition before dispatch', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const thread = memory.create(principal.userId, 'mock').id
  const manager = new VoiceSessionManager(memory, {
    azureStt: { nanosPerSecond: Number.NaN, provider: { async transcribe() { assert.fail('unpriced request') } } },
  })
  manager.update(principal, { ...defaultVoice, enabled: true, stt: 'azure', language: 'kk', azureAudioConsent: true })
  await assert.rejects(manager.transcribe(principal, thread, randomUUID(), wav(), signal), { code: 'price_unknown' })
  assert.equal(manager.report(principal).costs.stt.reserved, 0)
})
