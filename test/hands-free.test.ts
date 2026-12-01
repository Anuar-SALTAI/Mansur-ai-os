import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SpeechGate, InterruptionGate, runHandsFree, MAX_HANDS_FREE_TURNS } from '../src/voice/handsFree.ts'

test('silent audio never triggers speech and expires', () => {
  const gate = new SpeechGate(0)
  assert.equal(gate.sample(0, 11_999), 'continue')
  assert.equal(gate.sample(0, 12_000), 'idle')
  assert.equal(gate.heardSpeech, false)
})
test('brief noise is ignored; three loud frames and 1.2 seconds silence finish', () => {
  const gate = new SpeechGate(0)
  gate.sample(0.1, 75); gate.sample(0, 150)
  assert.equal(gate.heardSpeech, false)
  gate.sample(0.1, 225); gate.sample(0.1, 300); gate.sample(0.1, 375)
  assert.equal(gate.heardSpeech, true)
  assert.equal(gate.sample(0, 1574), 'continue')
  assert.equal(gate.sample(0, 1575), 'finish')
})
test('next capture waits for playback; empty capture ends without send', async () => {
  const calls: string[] = []
  let count = 0
  await runHandsFree(new AbortController().signal, {
    capture: async () => { calls.push('capture'); return count++ < 2 ? 'speech' : null },
    send: async (input) => { calls.push(input); return 'reply' },
    play: async (reply) => { calls.push(reply); return true },
  })
  assert.deepEqual(calls, ['capture','speech','reply','capture','speech','reply','capture'])
})
test('abort after capture prevents send', async () => {
  const controller = new AbortController()
  await runHandsFree(controller.signal, {
    capture: async () => { controller.abort(); return 'speech' },
    send: async () => { assert.fail('unexpected send'); return 'reply' },
    play: async () => { assert.fail('unexpected play'); return true },
  })
})
test('failed playback never opens the microphone again', async () => {
  let count = 0
  await runHandsFree(new AbortController().signal, {
    capture: async () => { count++; return 'speech' },
    send: async () => 'reply',
    play: async () => false,
  })
  assert.equal(count, 1)
})
test('session is bounded', async () => {
  let count = 0
  await runHandsFree(new AbortController().signal, {
    capture: async () => { count++; return 'speech' },
    send: async () => 'reply',
    play: async () => true,
  })
  assert.equal(count, MAX_HANDS_FREE_TURNS)
})

test('high sensitivity detects quiet speech while normal and low reject it', () => {
  const high = new SpeechGate(0, 'high')
  const normal = new SpeechGate(0, 'normal')
  const low = new SpeechGate(0, 'low')
  for (const time of [75, 150, 225]) {
    high.sample(0.04, time); normal.sample(0.04, time); low.sample(0.04, time)
  }
  assert.equal(high.heardSpeech, true)
  assert.equal(normal.heardSpeech, false)
  assert.equal(low.heardSpeech, false)
  assert.equal(high.sample(0, 1425), 'finish')
})
test('interruption ignores brief noise and fires only once on sustained sound', () => {
  const gate = new InterruptionGate('normal')
  assert.equal(gate.sample(0.3), false)
  assert.equal(gate.sample(0), false)
  for (let i = 0; i < 3; i++) assert.equal(gate.sample(0.2), false)
  assert.equal(gate.sample(0.2), true)
  assert.equal(gate.sample(0.2), false)
})
test('interruption threshold follows sensitivity and ignores playback silence', () => {
  const high = new InterruptionGate('high')
  const low = new InterruptionGate('low')
  for (let i = 0; i < 4; i++) assert.equal(low.sample(0.09), false)
  for (let i = 0; i < 3; i++) assert.equal(high.sample(0.09), false)
  assert.equal(high.sample(0.09), true)
  const silent = new InterruptionGate('high')
  for (let i = 0; i < 20; i++) assert.equal(silent.sample(0), false)
})
test('successful interruption resumes capture but explicit stop never resumes', async () => {
  const controller = new AbortController()
  let count = 0
  await runHandsFree(controller.signal, {
    capture: async () => { count++; return 'speech' },
    send: async () => 'reply',
    play: async () => { if (count === 2) controller.abort(); return true },
  })
  assert.equal(count, 2)
})
