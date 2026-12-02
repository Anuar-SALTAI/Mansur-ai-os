import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SpeechGate, InterruptionGate, runHandsFree, MAX_HANDS_FREE_TURNS } from '../src/voice/handsFree.ts'

test('silent audio never triggers speech and expires', () => {
  const gate = new SpeechGate(0)
  assert.equal(gate.sample(0, 11_999), 'continue')
  assert.equal(gate.sample(0, 12_000), 'idle')
  assert.equal(gate.heardSpeech, false)
})
test('brief noise is ignored; three loud frames and 1.6 seconds silence finish', () => {
  const gate = new SpeechGate(0)
  gate.sample(0.1, 75); gate.sample(0, 150)
  assert.equal(gate.heardSpeech, false)
  gate.sample(0.1, 225); gate.sample(0.1, 300); gate.sample(0.1, 375)
  assert.equal(gate.heardSpeech, true)
  assert.equal(gate.sample(0, 1974), 'continue')
  assert.equal(gate.sample(0, 1975), 'finish')
})
test('next capture waits for playback; empty capture ends without send', async () => {
  const calls: string[] = []
  let count = 0
  await runHandsFree(new AbortController().signal, {
    capture: async () => { calls.push('capture'); return count++ < 2 ? 'speech' : null },
    send: async (input) => { calls.push(input); return 'reply' },
    play: async (reply) => { calls.push(reply); return true },
  }, 0)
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
  }, 0)
  assert.equal(count, MAX_HANDS_FREE_TURNS)
})

test('the three sensitivity thresholds distinguish quiet, moderate and loud input', () => {
  for (const [level, expected] of [
    [0.04, [true, false, false]],
    [0.08, [true, true, false]],
    [0.13, [true, true, true]],
  ] as const) {
    const gates = (['high', 'normal', 'low'] as const).map((mode) => new SpeechGate(0, mode))
    for (const time of [75, 150, 225]) gates.forEach((gate) => gate.sample(level, time))
    assert.deepEqual(gates.map((gate) => gate.heardSpeech), expected)
  }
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

test('after playback, sustained input cannot start another turn before a quiet interval', () => {
  const gate = new SpeechGate(0, 'normal', true)
  for (const time of [75, 150, 225, 300, 375]) gate.sample(0.35, time)
  assert.equal(gate.heardSpeech, false)
  for (const time of [450, 525, 600]) gate.sample(0.01, time)
  for (const time of [675, 750, 825]) gate.sample(0.18, time)
  assert.equal(gate.heardSpeech, true)
  assert.equal(gate.sample(0, 2425), 'finish')
  const continuous = new SpeechGate(0, 'normal', true)
  for (let time = 75; time < 12_000; time += 75) continuous.sample(0.35, time)
  assert.equal(continuous.sample(0.35, 12_000), 'idle')
  assert.equal(continuous.heardSpeech, false)
})

test('headphone interruption discounts input at or below the playback leakage threshold', () => {
  const gate = new InterruptionGate('normal')
  for (let index = 0; index < 10; index++) assert.equal(gate.sample(0.2, 0.5), false)
  for (let index = 0; index < 3; index++) assert.equal(gate.sample(0.5, 0.5), false)
  assert.equal(gate.sample(0.5, 0.5), true)
})

test('stop cancels the playback tail wait without another capture', async () => {
  const controller = new AbortController()
  const captures: boolean[] = []
  let stop
  const result = runHandsFree(controller.signal, {
    capture: async (afterPlayback) => { captures.push(afterPlayback); return 'speech' },
    send: async () => 'reply',
    play: async () => {
      stop = setTimeout(() => controller.abort(), 0)
      return true
    },
  }, 10_000)
  await result
  clearTimeout(stop)
  assert.deepEqual(captures, [false])
})

test('next capture opts into the post-playback speech gate', async () => {
  const captures: boolean[] = []
  await runHandsFree(new AbortController().signal, {
    capture: async (afterPlayback) => { captures.push(afterPlayback); return afterPlayback ? null : 'speech' },
    send: async () => 'reply',
    play: async () => true,
  }, 0)
  assert.deepEqual(captures, [false, true])
})


test('a 1.25 second break and a quiet ending stay within the same utterance', () => {
  const gate = new SpeechGate(0)
  for (const time of [75, 150, 225, 300]) gate.sample(0.2, time)
  assert.equal(gate.sample(0, 1550), 'continue')
  // Below the normal onset threshold, above the trailing-speech threshold.
  for (const time of [1600, 1675, 1750, 1825]) assert.equal(gate.sample(0.045, time), 'continue')
  assert.equal(gate.sample(0, 3424), 'continue')
  assert.equal(gate.sample(0, 3425), 'finish')
})

test('only replay requests the playback guard when a local command consumed the turn', async () => {
  const captures: boolean[] = []
  await runHandsFree(new AbortController().signal, {
    capture: async (afterPlayback) => {
      captures.push(afterPlayback)
      return captures.length < 3 ? 'command' : null
    },
    command: async () => captures.length === 2 ? 'played' : true,
    send: async () => assert.fail('local commands cannot send a model request'),
    play: async () => assert.fail('local replay has its own playback'),
  }, 0)
  assert.deepEqual(captures, [false, false, true])
})
