import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import app from '../package.json' with { type: 'json' }
import { voiceCommand } from '../src/voice/commands.ts'
import { suggestSensitivity } from '../src/voice/calibration.ts'
import { runHandsFree } from '../src/voice/handsFree.ts'
import { measureAudio } from '../src/voice/audioQuality.ts'
import { pcmWave, defaultVoice, SAMPLE_RATE } from '../shared/voice.ts'
import { VOICE_REPLY_MAX_TOKENS } from '../shared/protocol.ts'
import { MansurCore } from '../server/core.ts'
import { Memory } from '../server/memory.ts'
import { ModelRouter } from '../server/providers/router.ts'
import type { MeteredProvider, ModelRequest } from '../server/providers/model.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import { voiceReservation } from '../server/voice/tariffs.ts'

const owner = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' } as const
const signal = new AbortController().signal
const wave = () => Buffer.from(pcmWave(new Int16Array(SAMPLE_RATE)))

test('voice command grammar accepts bilingual standalone commands and rejects mentions', () => {
  assert.equal(voiceCommand('  Мансұр, диалогті аяқта. '), 'stop')
  assert.equal(voiceCommand('МАНСУР, заверши диалог!'), 'stop')
  assert.equal(voiceCommand('Қайта айтшы!'), 'replay')
  assert.equal(voiceCommand('Повтори ответ.'), 'replay')
  assert.equal(voiceCommand('Мансур говори громче.'), 'louder')
  assert.equal(voiceCommand('Мансұр, дауысты бәсеңдет.'), 'quieter')
  assert.equal(voiceCommand('Мансұр, жылдамырақ сөйле.'), 'faster')
  assert.equal(voiceCommand('Мансур говори медленнее.'), 'slower')
  for (const mention of ['«Қайта айтшы»', 'Повтори ответ?', 'Не говори «Мансур, заверши диалог».',
    'Мансур, заверши диалог завтра.', 'Что значит Қайта айтшы?', 'Мансұр, диалогті аяқта\nСосын жауап бер.']) {
    assert.equal(voiceCommand(mention), undefined)
  }
})

test('command handling never invokes the model or resubmits after stop', async () => {
  const controller = new AbortController()
  const captures = ['Қайта айтшы', 'Көп аяқта. Диалогті аяқта']
  const handled: string[] = []
  await runHandsFree(controller.signal, {
    capture: async () => captures.shift() ?? null,
    command: async (input) => {
      const operation = voiceCommand(input)
      assert.ok(operation)
      handled.push(operation)
      if (operation === 'stop') controller.abort()
      return true
    },
    send: async () => assert.fail('command cannot invoke a model'),
    play: async () => assert.fail('command cannot invoke the paid play path'),
  }, 0)
  assert.deepEqual(handled, ['replay', 'stop'])
})

test('calibration only recommends a threshold with separated speech, low noise and no clipping', () => {
  assert.equal(suggestSensitivity(0.006, 0.05, 0.10), 'high')
  assert.equal(suggestSensitivity(0.02, 0.22, 0.35), 'normal')
  assert.equal(suggestSensitivity(0.05, 0.30, 0.55), 'low')
  assert.equal(suggestSensitivity(0.08, 0.15, 0.25), undefined)
  assert.equal(suggestSensitivity(0.01, 0.30, 0.98), undefined)
})

test('voice context preserves literal values, limits generation and sends allow-listed system metadata', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const requests: ModelRequest[] = []
  const model: MeteredProvider = {
    async countInput() { return 160 },
    async *stream(request, accounting) {
      requests.push(request)
      accounting?.onUsage({ input: 160, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 14, reasoning: 0 })
      yield 'Күнін нақтылап бересіз бе?'
    },
  }
  const original = '  «Сынақ-19» шартының 14 не 40-бабы, 12.05.2026.  '
  const manager = new VoiceSessionManager(memory, {
    azureStt: { nanosPerSecond: 100_000, provider: { async transcribe() {
      return { text: original, languages: ['kk'] }
    } } },
  })
  manager.update(owner, { ...defaultVoice, enabled: true, stt: 'azure', language: 'kk', azureAudioConsent: true,
    device: 'synthetic-private-device', tts: 'elevenlabs', elevenSynthesisConsent: true, autoplay: true })
  const router = new ModelRouter(model, [{ id: 'gpt-6-luna', provider: 'openai', client: model }])
  const core = new MansurCore(memory, router, undefined, () => manager.availability())
  const { id: conversationId } = core.create(owner, 'gpt-6-luna', true)
  const unrelated = core.create(owner, 'mock')
  memory.start(owner.userId, unrelated.id, randomUUID(), 'synthetic-unrelated-history', 'ru', 'test')
  const prior = randomUUID()
  memory.start(owner.userId, conversationId, prior, 'Сынақ-19 туралы бұрынғы сұрақ', 'kk', 'test')
  memory.finish(conversationId, prior, 'Құжат туралы сұрақ.', 'completed', null)
  const operation = randomUUID()
  const result = await manager.transcribe(owner, conversationId, operation, wave(), signal)
  const turnId = randomUUID()
  const submitted = '«Сынақ-19» шартының 14 не 40-бабы, күні 12.05.2026 ма?'
  const voiceTiming = { firstAudioMs: 3125.6, ttsMs: -1, sttMs: Infinity, device: 'synthetic-private-device' }
  const input = { conversationId, turnId, locale: 'kk', voiceSession: result.session, handsFree: true, text: submitted, cloudConsent: true, voiceTiming } as const
  await assert.rejects(core.run(owner, input, signal, () => {}), { code: 'cloud_consent' })
  memory.setCloudConsentMode(owner.userId, 'always')
  await core.run(owner, input, signal, () => {})
  assert.equal(requests[0].maxOutputTokens, VOICE_REPLY_MAX_TOKENS)
  assert.ok(requests[0].instructions.includes('MANSUR AI OS '+app.version+'; text model gpt-6-luna; mode hands-free; STT azure; TTS unavailable'))
  assert.match(requests[0].instructions, /Never silently substitute names, numbers, dates, amounts/)
  assert.match(requests[0].instructions, /ask one specific clarification/)
  assert.match(requests[0].instructions, /Configured speech locale: kk-KZ; local sensitivity: normal/)
  assert.match(requests[0].instructions, /Previous voice reply timing \(client measurements in milliseconds\): firstAudioMs=3126/)
  assert.doesNotMatch(requests[0].instructions, /ttsMs=|sttMs=/)
  assert.doesNotMatch(JSON.stringify(requests[0]), /synthetic-private-device|synthetic-unrelated-history/)
  assert.equal(requests[0].messages.at(-1)?.content, submitted)
  assert.ok(requests[0].messages.some(({ content }) => content === 'Сынақ-19 туралы бұрынғы сұрақ'))
  assert.equal(memory.getTurn(conversationId, turnId)?.originalTranscript, original)
  assert.equal(memory.getTurn(conversationId, turnId)?.input, submitted)
  await assert.rejects(core.run(owner, { ...input, turnId: randomUUID() }, signal, () => {}), { code: 'voice_session' })
  await assert.rejects(core.run(owner, { ...input, turnId: randomUUID(), voiceSession: undefined }, signal, () => {}), { code: 'invalid_request' })
})

test('stage budgets return the limiting scope and ledger separates estimates, reconciled amounts and reserves', (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const thread = memory.create(owner.userId, 'mock').id
  memory.setVoiceSettings(owner.userId, { ...defaultVoice, enabled: true, tts: 'azure', synthesisConsent: true })
  const operation = (maxNanos: number) => {
    const id = randomUUID()
    memory.beginVoiceOperation(owner.userId, thread, id, 'tts', true, null,
      voiceReservation('tts', id, maxNanos, 'test-tariff'))
    return id
  }
  const estimate = operation(1_000_000)
  memory.finishVoiceOperation(owner.userId, thread, estimate, 'done', { costNanos: 1_000_000 })
  const unknown = operation(4_000_000)
  memory.finishVoiceOperation(owner.userId, thread, unknown, 'failed', 'unconfirmed')
  const id = memory.billing.report(owner.userId).pending[0].id
  memory.billing.reconcile(owner.userId, id, 2_000_000)
  operation(3_000_000)
  const { tts } = memory.billing.voiceCosts(owner.userId)
  assert.equal(tts.confirmedMonth, 2_000_000)
  assert.equal(tts.estimatedMonth, 1_000_000)
  assert.equal(tts.reserved, 3_000_000)
  memory.billing.setLimits(owner.userId, { requestCents: 5, dayCents: 1, monthCents: 5 })
  assert.throws(() => operation(5_000_000), { code: 'budget_limit',
    budget: { stage: 'tts', scope: 'day', requiredNanos: 5_000_000, availableNanos: 4_000_000 } })
})


test('local PCM diagnostics measure edge margins and clipping without retaining samples', () => {
  const pcm = new Int16Array(SAMPLE_RATE)
  pcm.fill(2000, 3200, 12800)
  pcm[4000] = -32768
  const quality = measureAudio(pcm)
  assert.deepEqual(quality, { durationMs: 1000, peak: 1, clipping: 1 / SAMPLE_RATE, leadingMs: 200, trailingMs: 200 })
  assert.equal(measureAudio(new Int16Array(800)).leadingMs, null)
  assert.equal(measureAudio(new Int16Array(800)).trailingMs, null)
})
