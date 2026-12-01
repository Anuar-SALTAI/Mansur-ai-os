import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pcmWave, SAMPLE_RATE } from '../shared/voice.ts'
import { ElevenLabsVoice } from '../server/voice/elevenlabs.ts'

const dummyKey = 'synthetic-elevenlabs-test'
const voiceId = 'synthetic_voice_id'
const signal = new AbortController().signal
const wave = Buffer.from(pcmWave(new Int16Array(SAMPLE_RATE)))

test('ElevenLabs uses fixed endpoints, Scribe v3, explicit language and a configured v4 voice', async () => {
  const requests: RequestInit[] = []
  const provider = new ElevenLabsVoice(dummyKey, voiceId, async (url, init) => {
    assert.ok(init)
    requests.push(init)
    assert.equal(init.redirect, 'error')
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('xi-api-key'), dummyKey)
    if (String(url) === 'https://api.elevenlabs.io/v1/speech-to-text') {
      assert.ok(init.body instanceof FormData)
      assert.equal(init.body.get('model_id'), 'scribe_v3')
      assert.equal(init.body.get('tag_audio_events'), 'false')
      assert.equal(init.body.get('diarize'), 'false')
      assert.equal((init.body.get('file') as File).size, wave.length)
      return Response.json({ text: 'Сәлем, Мансұр!', language_code: 'kaz' })
    }
    assert.equal(String(url), 'https://api.elevenlabs.io/v1/text-to-speech/' + voiceId + '?output_format=mp3_44100_128')
    assert.deepEqual(JSON.parse(String(init.body)), { text: 'Сәлем!', model_id: 'eleven_v4' })
    return new Response(new Uint8Array([0xff, 0xfb]), { headers: { 'Content-Type': 'audio/mpeg' } })
  })
  assert.deepEqual(await provider.transcribe(wave, 'auto', signal), { text: 'Сәлем, Мансұр!', languages: ['kk'] })
  assert.equal((requests[0].body as FormData).has('language_code'), false)
  await provider.transcribe(wave, 'kk', signal)
  assert.equal((requests[1].body as FormData).get('language_code'), 'kk')
  const audio = await provider.speak('Сәлем!', 'kk-KZ-DauletNeural', signal)
  assert.equal(audio.type, 'audio/mpeg')
  assert.equal(audio.audio.length, 2)
  assert.equal(requests.length, 3)
})

test('ElevenLabs rejects unavailable voices without retry and preserves uncertain network failures', async () => {
  let calls = 0
  const refused = new ElevenLabsVoice(dummyKey, voiceId, async () => {
    calls++
    return Response.json({ detail: { code: 'paid_plan_required' } }, { status: 402 })
  })
  await assert.rejects(refused.speak('Сәлем!', 'kk-KZ-DauletNeural', signal), { code: 'provider_quota', rejected: true })
  assert.equal(calls, 1)
  const unavailable = new ElevenLabsVoice(dummyKey, voiceId, async () => {
    throw new Error('synthetic network failure')
  })
  await assert.rejects(unavailable.transcribe(wave, 'auto', signal), { code: 'provider_connection', rejected: false })
  assert.throws(() => new ElevenLabsVoice(dummyKey, '../unsafe'), /invalid_elevenlabs_voice/)
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(refused.transcribe(wave, 'auto', cancelled.signal), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('ElevenLabs rejects malformed and oversized transcription responses', async () => {
  const invalid = new ElevenLabsVoice(dummyKey, voiceId, async () => Response.json({ text: 123 }))
  await assert.rejects(invalid.transcribe(wave, 'ru', signal), { code: 'provider_unavailable' })
  const large = new ElevenLabsVoice(dummyKey, voiceId, async () => new Response('x'.repeat(256 * 1024 + 1)))
  await assert.rejects(large.transcribe(wave, 'auto', signal), { code: 'response_limit' })
})
