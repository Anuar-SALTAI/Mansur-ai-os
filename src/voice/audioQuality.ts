import { SAMPLE_RATE } from '../../shared/voice.ts'

export type CaptureEnd = 'manual' | 'silence' | 'limit' | 'idle'
export type AudioQuality = ReturnType<typeof measureAudio> & {
  end: CaptureEnd
  capped: boolean
  track: {
    sampleRate?: number
    channelCount?: number
    autoGainControl?: boolean
    noiseSuppression?: boolean
    echoCancellation?: boolean | string
  }
}

// Fixed 20 ms energy windows describe the exact PCM used by STT. This is
// indicative signal, not speech detection or a transcription confidence score.
export function measureAudio(pcm: Int16Array) {
  const windowSize = SAMPLE_RATE / 50
  let peak = 0
  let clipped = 0
  let first = -1
  let last = -1
  for (let start = 0; start < pcm.length; start += windowSize) {
    const end = Math.min(start + windowSize, pcm.length)
    let energy = 0
    for (let index = start; index < end; index++) {
      const value = Math.abs(pcm[index] / 32768)
      peak = Math.max(peak, value)
      if (value >= 0.98) clipped++
      energy += value * value
    }
    if (energy / (end - start) >= 0.01 ** 2) {
      if (first < 0) first = start
      last = end
    }
  }
  const ms = (samples: number) => Math.round(samples * 1000 / SAMPLE_RATE)
  return {
    durationMs: ms(pcm.length), peak, clipping: pcm.length ? clipped / pcm.length : 0,
    leadingMs: first < 0 ? null : ms(first),
    trailingMs: last < 0 ? null : ms(pcm.length - last),
  }
}
