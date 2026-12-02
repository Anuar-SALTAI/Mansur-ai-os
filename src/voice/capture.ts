import { MAX_RECORD_BYTES, MAX_RECORD_SECONDS, pcmWave, SAMPLE_RATE } from '../../shared/voice'

export class CaptureError extends Error {
  readonly code: 'microphone_denied' | 'microphone_missing' | 'audio_unavailable'
  constructor(code: CaptureError['code']) {
    super(code)
    this.code = code
  }
}

export function soundMeter(context: AudioContext, source: AudioNode, level: (value: number) => void) {
  const analyser = context.createAnalyser()
  analyser.fftSize = 256
  source.connect(analyser)
  const samples = new Float32Array(analyser.fftSize)
  const timer = window.setInterval(() => {
    analyser.getFloatTimeDomainData(samples)
    const rms = Math.sqrt(samples.reduce((total, value) => total + value * value, 0) / samples.length)
    level(Math.min(1, rms * 4))
  }, 75)
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    window.clearInterval(timer)
    source.disconnect(analyser)
    analyser.disconnect()
    level(0)
  }
}

async function microphoneStream(device: string, signal: AbortSignal) {
  signal.throwIfAborted()
  let cancel!: () => void
  try {
    return await new Promise<MediaStream>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      void navigator.mediaDevices.getUserMedia({ audio: {
        ...(device ? { deviceId: { exact: device } } : {}),
        channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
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

export async function openRecorder(device: string, signal: AbortSignal, level: (value: number) => void) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder || !globalThis.AudioContext) {
    throw new CaptureError('audio_unavailable')
  }
  signal.throwIfAborted()
  const stream = await microphoneStream(device, signal)
  const release = () => stream.getTracks().forEach((track) => track.stop())
  let context: AudioContext | undefined
  let stopMeter: (() => void) | undefined
  try {
    signal.throwIfAborted()
    context = new AudioContext()
    void context.resume().catch(() => {})
    stopMeter = soundMeter(context, context.createMediaStreamSource(stream), level)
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
    const stop = () => {
      if (recorder.state !== 'inactive') recorder.stop()
      release()
    }
    const cancel = () => {
      chunks = []
      stop()
    }
    recorder.ondataavailable = (event) => {
      if (signal.aborted || clipped) return
      bytes += event.data.size
      if (bytes > MAX_RECORD_BYTES) {
        clipped = true
        chunks = []
        stop()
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
      stop()
    }
    recorder.start(250)
    signal.addEventListener('abort', cancel, { once: true })
    const tracks = stream.getAudioTracks()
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
      return pcmWave(output)
    }).finally(() => {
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
export async function openMicMonitor(device: string, signal: AbortSignal, onLevel: (value: number) => void) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioContext) throw new CaptureError('audio_unavailable')
  signal.throwIfAborted()
  const stream = await microphoneStream(device, signal)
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
    if (stream.getAudioTracks()[0]?.getSettings().echoCancellation !== true) throw new CaptureError('audio_unavailable')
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
