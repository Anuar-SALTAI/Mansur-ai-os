import type { SpeechSensitivity } from '../../shared/voice.ts'

// Local amplitude-based speech gate, not a neural speech classifier.
// Meter values are scaled RMS (0..1); no audio or network access here.
export const END_SILENCE_MS = 1600

export const speechThresholds = { high: 0.025, normal: 0.06, low: 0.10 } as const

// A sustained local sound can interrupt playback only in explicitly enabled
// headphone mode. This gate does not identify a speaker or recognize words.
export class InterruptionGate {
  #consecutive = 0
  #fired = false
  readonly #threshold: number
  constructor(sensitivity: SpeechSensitivity) {
    this.#threshold = Math.max(0.05, speechThresholds[sensitivity] * 1.6)
  }
  sample(level: number, playbackLevel = 0): boolean {
    if (this.#fired) return false
    const threshold = Math.max(this.#threshold, playbackLevel * 0.65)
    this.#consecutive = level >= threshold ? this.#consecutive + 1 : 0
    if (this.#consecutive < 4) return false
    this.#fired = true
    return true
  }
}

export class SpeechGate {
  readonly #startedAt: number
  #lastSpeech: number
  #quietFrames = 0
  #armed: boolean
  #consecutive = 0
  #speech = false
  readonly #threshold: number
  constructor(now: number, sensitivity: SpeechSensitivity = 'normal', afterPlayback = false) {
    this.#startedAt = now
    this.#lastSpeech = now
    this.#threshold = speechThresholds[sensitivity]
    this.#armed = !afterPlayback
  }
  get armed() { return this.#armed }
  get heardSpeech() { return this.#speech }
  sample(level: number, now: number): 'continue' | 'finish' | 'idle' {
    if (!this.#speech && now - this.#startedAt >= 12_000) return 'idle'
    if (!this.#armed) {
      this.#quietFrames = level < this.#threshold ? this.#quietFrames + 1 : 0
      this.#armed = this.#quietFrames >= 3
      return 'continue'
    }
    const threshold = this.#speech ? this.#threshold * 0.65 : this.#threshold
    if (level >= threshold) {
      this.#consecutive++
      if (this.#speech || this.#consecutive >= 3) {
        this.#speech = true
        this.#lastSpeech = now
      }
    } else {
      this.#consecutive = 0
    }
    if (this.#speech && now - this.#lastSpeech >= END_SILENCE_MS) return 'finish'
    return 'continue'
  }
}
export const MAX_HANDS_FREE_TURNS = 20
export const PLAYBACK_TAIL_MS = 450

function waitForPlaybackTail(signal: AbortSignal, ms: number) {
  if (signal.aborted || ms === 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
export async function runHandsFree<T, R>(signal: AbortSignal, ops: {
  capture: (afterPlayback: boolean) => Promise<T | null>
  command?: (input: T) => Promise<boolean | 'played'>
  send: (input: T) => Promise<R | null>
  play: (reply: R) => Promise<boolean>
}, tailMs = PLAYBACK_TAIL_MS) {
  let afterPlayback = false
  for (let turn = 0; turn < MAX_HANDS_FREE_TURNS && !signal.aborted; turn++) {
    if (afterPlayback) await waitForPlaybackTail(signal, tailMs)
    if (signal.aborted) return
    const input = await ops.capture(afterPlayback)
    if (signal.aborted || input === null) return
    const command = await ops.command?.(input)
    if (command) {
      afterPlayback = command === 'played'
      continue
    }
    if (signal.aborted) return
    const reply = await ops.send(input)
    if (signal.aborted || reply === null) return
    const played = await ops.play(reply)
    if (signal.aborted || !played) return
    afterPlayback = true
  }
}
