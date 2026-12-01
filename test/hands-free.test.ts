import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SpeechGate, runHandsFree, MAX_HANDS_FREE_TURNS } from '../src/voice/handsFree.ts'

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
