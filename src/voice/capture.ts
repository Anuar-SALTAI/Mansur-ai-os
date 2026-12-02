import { measureAudio, type AudioQuality, type CaptureEnd } from './audioQuality'
import { MAX_RECORD_BYTES, MAX_RECORD_SECONDS, pcmWave, SAMPLE_RATE, type VoiceSettings } from '../../shared/voice'

export class CaptureError extends Error {
  readonly code: 'microphone_denied' | 'microphone_missing' | 'audio_unavailable'
  constructor(code: CaptureError['code']) {
    super(code)
    this.code = code
  }
}

export function soundMeter(context: AudioContext, source: AudioNode, level: (value: number, peak: number) => void, fftSize = 256) {
  const analyser = context.createAnalyser()
  analyser.fftSize = fftSize
  source.connect(analyser)
  const samples = new Float32Array(analyser.fftSize)
  const timer = window.setInterval(() => {
    analyser.getFloatTimeDomainData(samples)
    let squareSum = 0
    let peak = 0
    for (const sample of samples) {
      squareSum += sample * sample
      peak = Math.max(peak, Math.abs(sample))
    }
    level(Math.min(1, Math.sqrt(squareSum / samples.length) * 4), peak)
  }, 75)
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    window.clearInterval(timer)
    source.disconnect(analyser)
    analyser.disconnect()
    level(0, 0)
  }
}

type Processing = Pick<VoiceSettings, 'autoGain' | 'noiseSuppression'>

async function microphoneStream(device: string, settings: Processing, signal: AbortSignal) {
  signal.throwIfAborted()
  let cancel!: () => void
  try {
    return await new Promise<MediaStream>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      void navigator.mediaDevices.getUserMedia({ audio: {
        ...(device ? { deviceId: { exact: device } } : {}),
        channelCount: 1, echoCancellation: true, noiseSuppression: settings.noiseSuppression, autoGainControl: settings.autoGain,
      }, video: false }).then((stream) => {
        if (signal.aborted) stream.getTracks().forEach((track) => track.stop())
        else resolve(stream)
      }, reject)
    })
  } catch (error) {
    signal.throwIfAborted()
    const name = (error as DOMException).name
    if (name === 'NotAllowedError' || name === 'SecurityError') throw new CaptureError('microphone_denied')
    throw new CaptureError('microphone_missing')
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function openRecorder(device: string, settings: Processing, signal: AbortSignal, level: (value: number) => void) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder || !globalThis.AudioContext) {
    throw new CaptureError('audio_unavailable')
  }
  signal.throwIfAborted()
  const stream = await microphoneStream(device, settings, signal)
  const release = () => stream.getTracks().forEach((track) => track.stop())
  let context: AudioContext | undefined
  let stopMeter: (() => void) | undefined
  try {
    signal.throwIfAborted()
    context = new AudioContext()
    void context.resume().catch(() => {})
    stopMeter = soundMeter(context, context.createMediaStreamSource(stream), level, 1024)
    const audioContext = context
    const recorder = new MediaRecorder(stream, { audioBitsPerSecond: 48_000 })
    let chunks: Blob[] = []
    let clipped = false
    let bytes = 0
    let resolve!: (value: Blob | null) => void
    let reject!: (reason: Error) => void
    const ended = new Promise<Blob | null>((onResolve, onReject) => {
      resolve = onResolve
      reject = onReject
    })
    let end: CaptureEnd = 'manual'
    let flushTimeout: number | undefined
    const stop = (reason: CaptureEnd = 'manual') => {
      if (recorder.state === 'inactive') return
      end = reason
      recorder.stop()
      stopMeter?.()
      flushTimeout = window.setTimeout(() => {
        release()
        reject(new CaptureError('audio_unavailable'))
      }, 1000)
    }
    const cancel = () => {
      chunks = []
      if (recorder.state !== 'inactive') recorder.stop()
      release()
      stopMeter?.()
      resolve(null)
    }
    recorder.ondataavailable = (event) => {
      if (signal.aborted || clipped) return
      bytes += event.data.size
      if (bytes > MAX_RECORD_BYTES) {
        clipped = true
        chunks = []
        cancel()
        return
      }
      if (event.data.size) chunks.push(event.data)
    }
    recorder.onstop = () => {
      release()
      stopMeter?.()
      const blob = !signal.aborted && !clipped && bytes ? new Blob(chunks, { type: recorder.mimeType }) : null
      chunks = []
      resolve(blob)
    }
    const deviceLost = () => {
      reject(new CaptureError('microphone_missing'))
      cancel()
    }
    recorder.onerror = () => {
      chunks = []
      reject(new CaptureError('audio_unavailable'))
      cancel()
    }
    recorder.start(250)
    signal.addEventListener('abort', cancel, { once: true })
    const tracks = stream.getAudioTracks()
    const { sampleRate, channelCount, autoGainControl, noiseSuppression, echoCancellation } = tracks[0]?.getSettings() ?? {}
    const track = { sampleRate, channelCount, autoGainControl, noiseSuppression, echoCancellation }
    tracks.forEach((track) => track.addEventListener('ended', deviceLost, { once: true }))
    const result = ended.then(async (blob) => {
      if (!blob || signal.aborted) return null
      const data = await audioContext.decodeAudioData(await blob.arrayBuffer())
      signal.throwIfAborted()
      const source = data.getChannelData(0)
      const ratio = data.sampleRate / SAMPLE_RATE
      const length = Math.min(MAX_RECORD_SECONDS * SAMPLE_RATE, Math.floor(source.length / ratio))
      if (!length) return null
      const output = new Int16Array(length)
      for (let index = 0; index < length; index++) {
        const first = Math.floor(index * ratio)
        const end = Math.max(first + 1, Math.floor((index + 1) * ratio))
        let sum = 0
        for (let sample = first; sample < end; sample++) sum += source[sample] ?? 0
        output[index] = Math.max(-32768, Math.min(32767, Math.round(sum * 32768 / (end - first))))
      }
      const quality: AudioQuality = { ...measureAudio(output), track, end, capped: source.length / ratio > length + 1 }
      const wav = pcmWave(output)
      output.fill(0)
      return { wav, quality }
    }).finally(() => {
      window.clearTimeout(flushTimeout)
      release()
      signal.removeEventListener('abort', cancel)
      tracks.forEach((track) => track.removeEventListener('ended', deviceLost))
      stopMeter?.()
      void audioContext.close().catch(() => {})
    })
    return { stop, result }
  } catch (error) {
    release()
    stopMeter?.()
    void context?.close().catch(() => {})
    throw error
  }
}


// Headphone-only interruption detector: analyze microphone RMS locally.
// No MediaRecorder, blobs, transcription or network calls during playback.
export async function openMicMonitor(device: string, settings: Processing, signal: AbortSignal, onLevel: (value: number) => void) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioContext) throw new CaptureError('audio_unavailable')
  signal.throwIfAborted()
  const stream = await microphoneStream(device, settings, signal)
  let context: AudioContext | undefined
  let stopMeter: (() => void) | undefined
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    stream.getTracks().forEach(track => track.stop())
    stopMeter?.()
    void context?.close().catch(() => {})
  }
  try {
    signal.throwIfAborted()
    // If this browser or device cannot confirm echo cancellation, keep button interruption.
    const echo = stream.getAudioTracks()[0]?.getSettings().echoCancellation
    if (echo !== true && echo !== 'all') throw new CaptureError('audio_unavailable')
    signal.addEventListener('abort', close, { once: true })
    context = new AudioContext()
    await context.resume()
    signal.throwIfAborted()
    stopMeter = soundMeter(context, context.createMediaStreamSource(stream), value => {
      if (!signal.aborted) onLevel(value)
    })
  } catch (error) {
    close()
    throw error
  }
}

export async function sampleMicrophone(device: string, settings: Processing, signal: AbortSignal) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioContext) throw new CaptureError('audio_unavailable')
  const stream = await microphoneStream(device, settings, signal)
  let context: AudioContext | undefined
  let stopMeter: (() => void) | undefined
  const levels: number[] = []
  let peak = 0
  const close = () => {
    stream.getTracks().forEach((track) => track.stop())
    stopMeter?.()
    if (context && context.state !== 'closed') void context.close().catch(() => {})
  }
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    context = new AudioContext()
    void context.resume().catch(() => {})
    const track = stream.getAudioTracks()[0]
    stopMeter = soundMeter(context, context.createMediaStreamSource(stream), (rms, maximum) => {
      levels.push(rms)
      peak = Math.max(peak, maximum)
    }, 1024)
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        window.clearTimeout(timer)
        reject(signal.reason)
      }
      const timer = window.setTimeout(() => {
        signal.removeEventListener('abort', stop)
        resolve()
      }, 2_000)
      signal.addEventListener('abort', stop, { once: true })
    })
    if (track.readyState !== 'live' || context.state !== 'running' || levels.length < 10) {
      throw new CaptureError('audio_unavailable')
    }
    const { autoGainControl, noiseSuppression, echoCancellation } = track.getSettings()
    const sorted = levels.sort((a, b) => a - b)
    const rms = sorted[Math.floor(sorted.length * 0.8)]
    return { rms, peak, autoGainControl, noiseSuppression, echoCancellation }
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}
