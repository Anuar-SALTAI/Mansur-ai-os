import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { MansurCore } from '../server/core.ts'
import { readLaunchCredentials } from '../server/credentials.ts'
import { MockProvider } from '../server/providers/mock.ts'
import type { MeteredProvider } from '../server/providers/model.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { RemoteGateway } from '../server/remote/gateway.ts'
import { TelegramBotApi, type TelegramUpdate } from '../server/remote/telegram-api.ts'
import { TelegramChannel } from '../server/remote/telegram.ts'
import type { TelegramVoiceAudit } from '../server/remote/telegram-voice-diagnostics.ts'
import { duration } from '../server/voice/audio.ts'
import { AzureTranscription } from '../server/voice/azure-stt.ts'
import { ElevenLabsVoice } from '../server/voice/elevenlabs.ts'
import { VoiceSessionManager } from '../server/voice/session.ts'
import { remoteDefaults } from '../shared/remote.ts'
import { defaultVoice } from '../shared/voice.ts'
import { TestMemory } from './fixtures/resources.ts'

const fixtures = join(import.meta.dirname, 'fixtures', 'telegram')
const tones = [['android-eos', 4], ['web-a', 3], ['web-k', 5]] as const
const password = '  Мансұр — синтетическая фраза  '
const token = ['001122', 'fixture_transport_'.repeat(3)].join(':')
const voiceTranscript = 'Бүгін қазақша сөйлесеміз бе?'
const voiceAnswer = 'Иә, қазақша сөйлесе аламыз.'
const owner = { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' } as const
const uid = owner.userId
const model = 'gpt-6-luna'
const sttRate = 100_000
const ttsRate = 20_000

test('Android and both Web Ogg layouts decode to PCM WAV under the production Node permissions', async () => {
  const root = join(import.meta.dirname, '..')
  const runner = join(fixtures, 'decode.mjs')
  const reads = ['package.json', 'server', 'shared', 'dist', 'node_modules'].map((name) => join(root, name))
  for (const [name, seconds] of tones) {
    const audio = join(fixtures, name + '.ogg.b64')
    await promisify(execFile)(process.execPath, [
      '--permission', ...[...reads, runner, audio].map((path) => '--allow-fs-read=' + path), runner, audio, String(seconds),
    ], { cwd: root, timeout: 15_000, windowsHide: true })
  }
})

test('one-shot launch credentials preserve exact UTF-8 password and CRLF without accepting malformed input', async () => {
  const keys = ['fixture_openai_key', 'fixture_azure_key_', 'fixture_eleven_key', token]
  const pipe = (text: string) => {
    const bytes = Buffer.from(text, 'utf8')
    return Readable.from([bytes.subarray(0, 3), bytes.subarray(3)])
  }
  assert.deepEqual(await readLaunchCredentials(pipe([password, ...keys, ''].join('\r\n')), 4, true), { password, keys })
  assert.deepEqual(await readLaunchCredentials(pipe(password + '\n'), 0), { password, keys: [] })
  await assert.rejects(readLaunchCredentials(pipe([password, ...keys, 'extra'].join('\n')), 4, true), { message: 'invalid_credential' })
  await assert.rejects(readLaunchCredentials(pipe([password, ...keys, ''].join('\n')), 3, true), { message: 'invalid_credential' })
  await assert.rejects(readLaunchCredentials(pipe('x'.repeat(2049)), 0), { message: 'invalid_credential' })
})

type Transfer = 'message-only' | 'file-only' | 'no-api-size' | 'short' | 'long' | 'metadata-conflict' |
  'http-length-conflict' | 'partial' | 'duration-mismatch'
type Scenario = { stt?: 'azure' | 'elevenlabs'; failure?: 'tts' | 'audio_delivery' | 'get_file' | 'file_path' | 'ogg_crc' |
  'stt_budget' | 'stt_consent'; language?: 'ru' | 'kk'; noEos?: boolean; transfer?: Transfer }

function endOfPages(audio: Buffer, pages: number) {
  let offset = 0
  for (let page = 0; page < pages; page++) {
    assert.equal(audio.toString('ascii', offset, offset + 4), 'OggS')
    const laces = audio.subarray(offset + 27, offset + 27 + audio[offset + 26])
    offset += 27 + laces.length + laces.reduce((sum, size) => sum + size, 0)
  }
  return offset
}

async function callScenario({ stt = 'elevenlabs', failure, language = 'kk', noEos, transfer }: Scenario = {}) {
  using db = new TestMemory(':memory:')
  const audit: Parameters<TelegramVoiceAudit>[] = []
  const calls: string[] = []
  const messages: string[] = []
  const now = Math.floor(Date.now() / 1_000) * 1_000
  const chat = 875_355
  const source = Buffer.from(readFileSync(join(fixtures, stt === 'azure' ? 'web-k.ogg.b64' : 'android-eos.ogg.b64'), 'utf8'), 'base64')
  const audioFile = noEos ? source.subarray(0, stt === 'azure' ? endOfPages(source, 7) : endOfPages(source, 102)) : source
  const seconds = stt === 'azure' ? 5 : noEos ? 2 : 4
  const messageSize = transfer === 'file-only' || transfer === 'no-api-size' ? undefined : audioFile.length
  const fileSize = transfer === 'message-only' || transfer === 'no-api-size' ? undefined :
    transfer === 'metadata-conflict' ? audioFile.length + 1 : audioFile.length
  if (failure === 'ogg_crc') audioFile[audioFile.length - 2] ^= 1
  const response = (result: unknown) => Response.json({ ok: true, result })
  const fileId = 'audio-fixture_id'
  const filePath = 'voice/file_19.oga'
  const api = new TelegramBotApi(token, async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.telegram.org')
    assert.equal(init?.redirect, 'error')
    switch (url.pathname.split('/').at(-1)) {
      case 'getFile':
        calls.push('getFile')
        assert.deepEqual(JSON.parse(String(init?.body)), { file_id: fileId })
        if (failure === 'get_file') throw new Error(String(input))
        return response({ file_path: failure === 'file_path' ? '../private.oga' : filePath, file_size: fileSize })
      case 'file_19.oga': {
        calls.push('download')
        assert.equal(url.pathname, '/file/bot' + token + '/' + filePath)
        assert.equal(new Headers(init?.headers).get('accept-encoding'), 'identity')
        const body = transfer === 'short' ? audioFile.subarray(0, endOfPages(audioFile, 101)) :
          transfer === 'long' ? Buffer.concat([audioFile, Buffer.alloc(1)]) : audioFile
        const headers = new Headers({ 'Content-Type': 'application/octet-stream' })
        if (transfer === 'http-length-conflict') headers.set('Content-Length', String(audioFile.length + 1))
        if (transfer === 'no-api-size') headers.set('Content-Length', String(audioFile.length))
        return new Response(new Uint8Array(body), { headers, status: transfer === 'partial' ? 206 : 200 })
      }
      case 'sendMessage': {
        const data = JSON.parse(String(init?.body)) as { chat_id: number; text: string }
        assert.equal(data.chat_id, chat)
        messages.push(data.text)
        calls.push('sendMessage')
        return response({})
      }
      case 'sendVoice': {
        calls.push('sendVoice')
        assert.ok(init?.body instanceof FormData)
        assert.equal(init.body.get('chat_id'), String(chat))
        const sound = init.body.get('voice')
        assert.ok(sound instanceof File)
        assert.equal(sound.name, 'mansur.mp3')
        assert.equal(sound.type, 'audio/mpeg')
        if (failure === 'audio_delivery') return new Response(null, { status: 429 })
        return response({})
      }
      default: assert.fail('Unexpected Bot API call')
    }
  })
  const eleven = new ElevenLabsVoice('fixture_eleven_value', 'fixture_voice', async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.hostname, 'api.elevenlabs.io')
    if (url.pathname.endsWith('/speech-to-text')) {
      calls.push('eleven-stt')
      assert.ok(init?.body instanceof FormData)
      assert.equal(init.body.get('model_id'), 'scribe_v3')
      assert.equal(init.body.get('language_code'), language)
      assert.equal(init.body.get('timestamps_granularity'), 'none')
      const file = init.body.get('file')
      assert.ok(file instanceof File)
      assert.equal(file.type, 'audio/wav')
      assert.ok(Math.abs(duration(Buffer.from(await file.arrayBuffer())) - seconds) < 0.03)
      return Response.json({ text: voiceTranscript, language_code: 'kaz' })
    }
    calls.push('eleven-tts')
    assert.ok(url.pathname.endsWith('/text-to-speech/fixture_voice'))
    assert.deepEqual(JSON.parse(String(init?.body)), { text: voiceAnswer, model_id: 'eleven_v4' })
    if (failure === 'tts') return new Response('discarded provider response', { status: 500 })
    return new Response(new Uint8Array([0x49, 0x44, 0x33]), { headers: { 'Content-Type': 'audio/mpeg' } })
  })
  const azure = new AzureTranscription('fixture_azure_value', async (input, init) => {
    calls.push('azure-stt')
    assert.equal(new URL(String(input)).searchParams.get('language'), 'kk-KZ')
    assert.equal(new Headers(init?.headers).get('content-type'), 'audio/wav; codecs=audio/pcm; samplerate=16000')
    assert.ok(init?.body instanceof Uint8Array)
    assert.ok(Math.abs(duration(Buffer.from(init.body)) - 5) < 0.03)
    return Response.json({ RecognitionStatus: 'Success', DisplayText: voiceTranscript })
  })
  const provider: MeteredProvider = {
    async countInput() { return 90 },
    async *stream(request, accounting) {
      calls.push('luna')
      assert.equal(request.messages.at(-1)?.content, voiceTranscript)
      accounting?.onUsage({ input: 90, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 8, reasoning: 0 })
      yield voiceAnswer
    },
  }
  const router = new ModelRouter(new MockProvider(), [{ id: model, provider: 'openai', client: provider }])
  const core = new MansurCore(db, router)
  try {
    const conversation = core.create(owner, model, true).id
    db.setCloudConsentMode(uid, 'always')
    db.setVoiceSettings(uid, { ...defaultVoice, enabled: true, autoplay: true, language, stt, tts: 'elevenlabs',
      elevenAudioConsent: failure !== 'stt_consent', azureAudioConsent: true, elevenSynthesisConsent: true })
    if (failure === 'stt_budget') db.billing.setLimits(uid, { requestCents: 5, dayCents: 0, monthCents: 100 })
    const gateway = new RemoteGateway(db, password, undefined, true, () => now)
    const code = gateway.manage({ action: 'pair', password, pairing: {
      channel: 'telegram', label: 'Voice fixture', conversation, flags: { ...remoteDefaults, cloud: true, voice: true, shareResults: true },
    } }).code!
    const voice = new VoiceSessionManager(db, {
      azureStt: { provider: azure, nanosPerSecond: sttRate }, elevenStt: { provider: eleven, nanosPerSecond: sttRate },
      elevenTts: { provider: eleven, nanosPerCharacter: ttsRate },
    })
    const channel = new TelegramChannel({ gateway, memory: db, core, voice, wire: api, now: () => now,
      auditVoice: (stage, outcome) => audit.push([stage, outcome]) })
    const update = (id: number, content: Pick<NonNullable<TelegramUpdate['message']>, 'text' | 'voice'>) => ({
      update_id: id, message: { date: now / 1000, from: { id: chat, language_code: 'ru' }, chat: { id: chat, type: 'private' }, ...content },
    })
    const signal = AbortSignal.timeout(5_000)
    await channel.accept(update(1, { text: '/link ' + code }), signal)
    gateway.manage({ action: 'confirmTelegram', password, user: chat, chat })
    messages.length = 0
    calls.length = 0
    const incoming = update(2, { voice: { file_id: fileId, duration: transfer === 'duration-mismatch' ? seconds + 2 : seconds,
      file_size: messageSize, mime_type: 'audio/ogg' } })
    await channel.accept(incoming, signal)
    await channel.idle()
    await channel.accept(incoming, signal)
    await channel.idle()
    return { messages, calls, audit, turns: db.detail(uid, conversation)?.turns,
      agents: core.agents.view(owner).tasks.length, costs: db.billing.voiceCosts(uid) }
  } finally { await core.stop() }
}

test('Telegram getFile and download through ElevenLabs or Azure STT, Luna and ElevenLabs sendVoice', async () => {
  for (const [stt, seconds] of [['elevenlabs', 4], ['azure', 5]] as const) {
    const result = await callScenario({ stt })
    assert.deepEqual(result.messages, [voiceAnswer])
    assert.deepEqual(result.calls, ['getFile', 'download', stt === 'azure' ? 'azure-stt' : 'eleven-stt', 'luna', 'sendMessage', 'eleven-tts', 'sendVoice'])
    assert.deepEqual(result.audit.map(([stage]) => stage), [
      'metadata', 'file_id', 'get_file', 'file_path', 'download', 'ogg', 'decoder', 'decode', 'wav', 'stt', 'dialogue', 'text_delivery', 'tts', 'audio_delivery',
    ])
    assert.ok(result.audit.every(([, code]) => code === 'ok'))
    assert.equal(result.turns?.length, 1)
    assert.equal(result.turns[0].originalTranscript, voiceTranscript)
    assert.equal(result.costs.stt.estimatedMonth, sttRate * seconds)
    assert.ok(result.costs.text.month > 0)
    assert.equal(result.costs.tts.estimatedMonth, ttsRate * voiceAnswer.length)
    assert.ok(Object.values(result.costs).every((cost) => cost.reserved === 0))
  }
})

test('complete Telegram audio without EOS reaches both STT providers, Luna and TTS with a warning and normal billing', async () => {
  for (const [stt, transfer, seconds] of [['elevenlabs', 'message-only', 2], ['azure', 'file-only', 5]] as const) {
    const { messages, calls, audit, turns, costs } = await callScenario({ noEos: true, stt, transfer })
    assert.deepEqual(messages, [voiceAnswer])
    assert.deepEqual(calls, ['getFile', 'download', stt === 'azure' ? 'azure-stt' : 'eleven-stt', 'luna', 'sendMessage', 'eleven-tts', 'sendVoice'])
    assert.deepEqual(audit.filter(([, code]) => code !== 'ok'), [['ogg', 'ogg_no_eos']])
    assert.equal(turns?.[0]?.status, 'completed')
    assert.equal(costs.stt.estimatedMonth, sttRate * seconds)
    assert.ok(costs.text.month > 0 && costs.tts.month > 0)
    assert.ok(Object.values(costs).every((cost) => cost.reserved === 0))
  }
})

test('Telegram rejects size conflicts, partial downloads and unverified or substantially short EOF before STT and agents', async () => {
  for (const [transfer, stage, reason] of [
    ['short', 'download', 'download_size_mismatch'], ['long', 'download', 'download_size_mismatch'],
    ['metadata-conflict', 'download', 'download_size_mismatch'], ['http-length-conflict', 'download', 'download_size_mismatch'],
    ['partial', 'download', 'download_partial'], ['no-api-size', 'ogg', 'ogg_eos_unverified'],
    ['duration-mismatch', 'ogg', 'ogg_duration_mismatch'],
  ] as const) {
    const { messages, calls, audit, turns, agents, costs } = await callScenario({ noEos: true, transfer })
    assert.deepEqual(audit.at(-1), [stage, reason])
    assert.deepEqual(calls, transfer === 'metadata-conflict' ? ['getFile', 'sendMessage'] : ['getFile', 'download', 'sendMessage'])
    assert.equal(messages.length, 1)
    assert.ok(messages[0].endsWith(stage + '/' + reason))
    assert.equal(turns?.length, 0)
    assert.equal(agents, 0)
    assert.ok(Object.values(costs).every((cost) => cost.reserved === 0 && cost.month === 0))
  }
})

test('Telegram TTS or upload failure preserves the delivered Kazakh text, reports its own stage, and does not retry', async () => {
  for (const stage of ['tts', 'audio_delivery'] as const) {
    const { messages, calls, audit, turns, costs } = await callScenario({ failure: stage })
    const reason = stage === 'tts' ? 'provider_unavailable' : 'provider_rate_limit'
    assert.equal(messages.length, 2)
    assert.equal(messages[0], voiceAnswer)
    assert.match(messages[1], /^Мәтіндік жауап MANSUR ішінде сақталды\./u)
    assert.ok(messages[1].endsWith(stage + '/' + reason))
    assert.deepEqual(audit.at(-1), [stage, reason])
    assert.equal(turns?.[0]?.status, 'completed')
    assert.equal(turns[0].output, voiceAnswer)
    assert.equal(calls.filter((name) => name === 'eleven-tts').length, 1)
    assert.equal(calls.filter((name) => name === 'sendVoice').length, stage === 'tts' ? 0 : 1)
    assert.equal(costs.tts.reserved, stage === 'tts' ? ttsRate * voiceAnswer.length : 0)
    assert.equal(costs.tts.estimatedMonth, stage === 'tts' ? 0 : ttsRate * voiceAnswer.length)
  }
})

test('Telegram voice reports safe Russian stages and never calls paid transports after failed retrieval, consent or budget', async () => {
  for (const [failure, stage, reason] of [
    ['get_file', 'get_file', 'provider_connection'], ['file_path', 'file_path', 'voice_audio'],
    ['ogg_crc', 'ogg', 'ogg_crc'],
    ['stt_budget', 'stt', 'budget_limit'], ['stt_consent', 'stt', 'voice_consent'],
  ] as const) {
    const { messages, calls, audit, turns, costs } = await callScenario({ failure, language: 'ru' })
    assert.deepEqual(audit.at(-1), [stage, reason])
    assert.equal(messages.length, 1)
    assert.match(messages[0], /[А-Яа-я]/u)
    assert.ok(messages[0].endsWith(stage + '/' + reason))
    assert.ok(!JSON.stringify([messages, audit]).includes(token))
    assert.ok(!JSON.stringify([messages, audit]).includes('api.telegram.org'))
    assert.ok(calls.every((name) => ['getFile', 'download', 'sendMessage'].includes(name)))
    assert.equal(turns?.length, 0)
    assert.ok(Object.values(costs).every((cost) => cost.reserved === 0 && cost.month === 0))
  }
})
