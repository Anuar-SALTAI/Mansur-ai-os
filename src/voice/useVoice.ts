import { useCallback, useEffect, useRef, useState } from 'react'
import type { ErrorCode, Locale } from '../../shared/protocol'
import { defaultVoice, sttConsent, ttsConsent, MAX_RECORD_SECONDS, type Transcribed, type VoiceReport, type VoiceSettings } from '../../shared/voice'
import { ApiError, type conversationApi } from '../api'
import { useStore, type VoicePhase } from '../store'
import { CaptureError, openMicMonitor, openRecorder, soundMeter } from './capture'
import { InterruptionGate, SpeechGate, type Sensitivity } from './handsFree'

type VoiceClient = ReturnType<typeof conversationApi>['voice']
type Target = { conversation: string; turn: string }
export type VoiceError = ErrorCode | CaptureError['code'] | 'playback_blocked'

type Playback = { element: HTMLAudioElement; url: string; disposeMeter?: () => void; context?: AudioContext; settle?: (played: boolean) => void; monitor?: AbortController; interrupt?: () => void }
type AudioCache = { key: string; blob: Blob }

const level = (value: number) => useStore.getState().setAudioLevel(value)

export function useVoice(client: VoiceClient | undefined, locale: Locale, conversation: string | undefined,
  newReply: Target | null, accept: (result: Transcribed) => void) {
  const [report, setReport] = useState<VoiceReport | null>(null)
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [error, setError] = useState<VoiceError | null>(null)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [sensitivity, setSensitivity] = useState<Sensitivity>('normal')
  const [headphoneInterrupt, setHeadphoneInterrupt] = useState(false)
  const [monitorFailed, setMonitorFailed] = useState(false)
  const current = useRef<AbortController | null>(null)
  const recorder = useRef<Awaited<ReturnType<typeof openRecorder>> | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const audio = useRef<Playback | null>(null)
  const cache = useRef<AudioCache | null>(null)
  const autoSeen = useRef<string | null>(null)
  const acceptLatest = useRef(accept)
  const settings = report?.settings ?? defaultVoice
  const sttReady = settings.stt === 'mock' || (sttConsent(settings) && (settings.stt === 'openai' ? report?.available.openai : settings.stt === 'azure' ? report?.available.azureStt : report?.available.elevenStt))
  const ttsReady = settings.tts === 'mock' || (ttsConsent(settings) && (settings.tts === 'azure' ? report?.available.azure : report?.available.elevenTts))

  useEffect(() => { acceptLatest.current = accept }, [accept])
  useEffect(() => { useStore.getState().setVoicePhase(settings.enabled ? phase : 'idle') }, [phase, settings.enabled])

  const disposePlayback = useCallback(() => {
    const playing = audio.current
    audio.current = null
    if (!playing) return
    playing.monitor?.abort()
    playing.settle?.(false)
    playing.element.onended = null
    playing.element.onerror = null
    playing.element.pause()
    playing.element.removeAttribute('src')
    playing.element.load()
    playing.disposeMeter?.()
    void playing.context?.close().catch(() => {})
    URL.revokeObjectURL(playing.url)
    level(0)
  }, [])

  const dispose = useCallback(() => {
    current.current?.abort()
    current.current = null
    recorder.current = null
    window.clearTimeout(timer.current)
    disposePlayback()
  }, [disposePlayback])

  useEffect(() => {
    let live = true
    if (client) void client.report().then((result) => { if (live) setReport(result) }).catch(() => {})
    return () => {
      live = false
      dispose()
      cache.current = null
    }
  }, [client, dispose])

  useEffect(() => {
    return () => {
      dispose()
      cache.current = null
    }
  }, [conversation, dispose])

  async function refresh() {
    if (client) setReport(await client.report())
  }

  const refreshDevices = async () => {
    const available = await navigator.mediaDevices?.enumerateDevices().catch(() => [])
    setDevices((available ?? []).filter((entry) => entry.kind === 'audioinput'))
  }

  function fail(reason: unknown, fallback: VoiceError = 'connection_lost') {
    setError(reason instanceof ApiError || reason instanceof CaptureError ? reason.code : fallback)
    setPhase('error')
  }

  async function save(next: VoiceSettings) {
    if (!client) return false
    setError(null)
    try {
      setReport(await client.save(next))
      if (!next.enabled || next.stt !== settings.stt || next.tts !== settings.tts || next.voice !== settings.voice ||
          next.device !== settings.device || next.language !== settings.language ||
          (sttConsent(settings) && !sttConsent(next)) || (ttsConsent(settings) && !ttsConsent(next))) {
        dispose()
        cache.current = null
        setPhase('idle')
      }
      if (audio.current) {
        audio.current.element.volume = next.volume
        audio.current.element.playbackRate = next.speed
      }
      return true
    } catch (reason) {
      fail(reason)
      return false
    }
  }

  function reset() {
    dispose()
    setError(null)
    setPhase('idle')
  }

  function stop() {
    reset()
    setPhase('stopped')
    void refresh().catch(() => {})
  }

  function stopRecording() {
    recorder.current?.stop()
  }

  async function start(automatic = false): Promise<Transcribed | null> {
    if (!client || !conversation || !settings.enabled || !sttReady || current.current || audio.current) return null
    setError(null)
    setPhase('requesting')
    const controller = new AbortController()
    current.current = controller
    try {
      let gate: SpeechGate | null = null
      const capture = await openRecorder(settings.device, controller.signal, (value) => {
        level(value)
        const action = gate?.sample(value, performance.now())
        if (action === 'finish' || action === 'idle') recorder.current?.stop()
      })
      if (controller.signal.aborted) return null
      recorder.current = capture
      if (automatic) gate = new SpeechGate(performance.now(), sensitivity)
      setPhase('listening')
      void refreshDevices()
      timer.current = window.setTimeout(capture.stop, MAX_RECORD_SECONDS * 1000)
      const wav = await capture.result
      if (!wav) {
        if (!controller.signal.aborted) throw new ApiError('voice_audio')
        return null
      }
      try {
        if (controller.signal.aborted) return null
        recorder.current = null
        if (gate && !gate.heardSpeech) { setPhase('idle'); return null }
        setPhase('recognizing')
        const result = await client.transcribe(conversation, crypto.randomUUID(), wav, controller.signal)
        if (controller.signal.aborted) return null
        if (!automatic) acceptLatest.current(result)
        setPhase('idle')
        return result.text.trim() ? result : null
      } finally {
        new Uint8Array(wav).fill(0)
      }
    } catch (reason) {
      if (!controller.signal.aborted) fail(reason, 'audio_unavailable')
      return null
    } finally {
      if (current.current === controller) {
        current.current = null
        recorder.current = null
        window.clearTimeout(timer.current)
        void refresh().catch(() => {})
      }
    }
  }

  function interrupt() {
    audio.current?.interrupt?.()
  }

  const speak = useCallback(async (target?: Target, automatic = false, waitForEnd = false): Promise<boolean> => {
    if (!client || !settings.enabled || !ttsReady || current.current) return false
    disposePlayback()
    const controller = new AbortController()
    current.current = controller
    setError(null)
    setPhase('preparing')
    setMonitorFailed(false)
    const key = [target?.conversation, target?.turn, settings.tts, settings.voice, settings.language, target ? '' : locale].join('|')
    let context: AudioContext | undefined
    try {
      if (globalThis.AudioContext) {
        try {
          context = new AudioContext()
          void context.resume().catch(() => {})
        } catch {
          context = undefined
        }
      }
      const blob = cache.current?.key === key ? cache.current.blob
        : await client.speak(crypto.randomUUID(), locale, controller.signal, target && { ...target, automatic })
      if (controller.signal.aborted) return false
      cache.current = { key, blob }
      const url = URL.createObjectURL(blob)
      const element = new Audio(url)
      element.volume = settings.volume
      element.playbackRate = settings.speed
      let settle: ((played: boolean) => void) | undefined
      const ended = waitForEnd ? new Promise<boolean>((resolve) => { settle = resolve }) : null
      const interruptPlayback = () => {
        if (controller.signal.aborted || audio.current?.element !== element) return
        settle?.(true)
        disposePlayback()
        setPhase('idle')
      }
      audio.current = { element, url, context, settle, interrupt: waitForEnd ? interruptPlayback : undefined }
      if (context?.state === 'running') {
        const source = context.createMediaElementSource(element)
        source.connect(context.destination)
        audio.current.disposeMeter = soundMeter(context, source, level)
      }
      element.onended = () => {
        settle?.(true)
        disposePlayback()
        setPhase('idle')
      }
      element.onerror = () => {
        disposePlayback()
        setError('voice_audio')
        setPhase('error')
      }
      try {
        await element.play()
      } catch {
        throw new CaptureError('audio_unavailable')
      }
      if (!controller.signal.aborted && audio.current?.element === element) {
        setPhase('playing')
        if (waitForEnd && headphoneInterrupt) {
          const monitor = new AbortController()
          audio.current.monitor = monitor
          const gate = new InterruptionGate(sensitivity)
          void openMicMonitor(settings.device, monitor.signal, value => {
            if (!monitor.signal.aborted && gate.sample(value)) interruptPlayback()
          }).catch(() => {
            if (!monitor.signal.aborted) setMonitorFailed(true)
          })
        }
      }
      return ended ? await ended : !controller.signal.aborted
    } catch (reason) {
      if (current.current === controller) disposePlayback()
      if (!controller.signal.aborted) {
        setError(reason instanceof ApiError ? reason.code : 'playback_blocked')
        setPhase('error')
      }
      return false
    } finally {
      if (context && audio.current?.context !== context && context.state !== 'closed') void context.close().catch(() => {})
      if (current.current === controller) {
        current.current = null
        const updated = await client.report().catch(() => null)
        if (updated) setReport(updated)
      }
    }
  }, [client, disposePlayback, locale, settings, ttsReady, headphoneInterrupt, sensitivity])

  useEffect(() => {
    if (!newReply || autoSeen.current === newReply.turn) return
    if (newReply.conversation === conversation && settings.enabled && settings.autoplay &&
        ttsReady) {
      let live = true
      queueMicrotask(() => {
        if (live) {
          autoSeen.current = newReply.turn
          void speak(newReply, true)
        }
      })
      // The reply is marked only when the scheduled playback is dispatched.
      return () => { live = false }
    }
    autoSeen.current = newReply.turn
  }, [conversation, newReply, ttsReady, settings, speak])

  const canRecord = Boolean(client && conversation && settings.enabled &&
    sttReady)
  const canSpeak = Boolean(client && settings.enabled &&
    ttsReady)
  return { report: client ? report : null, phase, error, devices, refreshDevices, save, start, stopRecording, stop, reset, speak, interrupt, canRecord, canSpeak,
    sensitivity, setSensitivity, headphoneInterrupt, setHeadphoneInterrupt, monitorFailed }
}
