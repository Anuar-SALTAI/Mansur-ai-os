// Local amplitude-based speech gate, not a neural speech classifier.
// Meter values are scaled RMS (0..1); no audio or network access here.
export class SpeechGate {
  #startedAt: number
  #lastSpeech: number
  #consecutive = 0
  #speech = false
  constructor(now: number) { this.#startedAt = now; this.#lastSpeech = now }
  get heardSpeech() { return this.#speech }
  sample(level: number, now: number): 'continue' | 'finish' | 'idle' {
    if (level >= 0.06) {
      this.#consecutive++
      if (this.#speech || this.#consecutive >= 3) {
        this.#speech = true
        this.#lastSpeech = now
      }
    } else {
      this.#consecutive = 0
    }
    if (!this.#speech && now - this.#startedAt >= 12_000) return 'idle'
    if (this.#speech && now - this.#lastSpeech >= 1_200) return 'finish'
    return 'continue'
  }
}
export const MAX_HANDS_FREE_TURNS = 20
export async function runHandsFree<T, R>(signal: AbortSignal, ops: {
  capture: () => Promise<T | null>
  send: (input: T) => Promise<R | null>
  play: (reply: R) => Promise<boolean>
}) {
  for (let turn = 0; turn < MAX_HANDS_FREE_TURNS && !signal.aborted; turn++) {
    const input = await ops.capture()
    if (signal.aborted || input === null) return
    const reply = await ops.send(input)
    if (signal.aborted || reply === null) return
    const played = await ops.play(reply)
    if (signal.aborted || !played) return
  }
}
