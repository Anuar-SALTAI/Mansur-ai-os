import { useCallback, useEffect, useRef, useState } from 'react'
import type { BudgetLimit, ErrorCode, Locale } from '../../shared/protocol'
import { defaultVoice, sttConsent, ttsConsent, MAX_RECORD_SECONDS, type Transcribed, type VoiceReport, type VoiceSettings, type VoiceTiming } from '../../shared/voice'
import { ApiError, type conversationApi } from '../api'
import { useStore, type VoicePhase } from '../store'
import type { AudioQuality } from './audioQuality'
import { CaptureError, openMicMonitor, openRecorder, soundMeter } from './capture'
import type { VoiceCommand } from './commands'
import { InterruptionGate, SpeechGate } from './handsFree'

type VoiceClient = ReturnType<typeof conversationApi>['voice']
type Target = { conversation: string; turn: string }
export type VoiceError = ErrorCode | CaptureError['code'] | 'playback_blocked'

type Playback = {
  element: HTMLAudioElement
  url: string
  disposeMeter?: () => void
  context?: AudioContext
  settle?: (played: boolean) => void
  monitor?: AbortController
  interrupt?: () => void
  timeout?: number
}
type AudioCache = { key: string; blob: Blob; target?: Target }

const level = (value: number) => useStore.getState().setAudioLevel(value)

export function useVoice(client: VoiceClient | undefined, locale: Locale, conversation: string | undefined,
  newReply: Target | null, accept: (result: Transcribed) => void) {
  const [report, setReport] = useState<VoiceReport | null>(null)
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [budget, setBudget] = useState<BudgetLimit>()
  const [quality, setQuality] = useState<AudioQuality>()
  const [latency, setLatency] = useState<VoiceTiming>({})
  const [error, setError] = useState<VoiceError | null>(null)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [headphoneInterrupt, setHeadphoneInterrupt] = useState(false)
  const [monitoring, setMonitoring] = useState(false)
  const [monitorFailed, setMonitorFailed] = useState(false)
  const current = useRef<AbortController | null>(null)
  const synthesis = useRef<{ controller: AbortController; interrupted: boolean; waiting: boolean } | null>(null)
  const recorder = useRef<Awaited<ReturnType<typeof openRecorder>> | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const audio = useRef<Playback | null>(null)
  const cache = useRef<AudioCache | null>(null)
  const pendingStt = useRef<number | undefined>(undefined)
  const timing = useRef<VoiceTiming>({})
  const previousTiming = useRef<VoiceTiming | undefined>(undefined)
  const latencyOrigin = useRef<number | null>(null)
  const levels = useRef<{ volume: number; speed: number } | null>(null)
  const reportRevision = useRef({ value: 0 })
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
    window.clearTimeout(playing.timeout)
    playing.monitor?.abort()
    if (playing.monitor) setMonitoring(false)
    playing.settle?.(false)
    playing.element.onended = null
    playing.element.onerror = null
    playing.element.muted = true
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
    level(0)
  }, [disposePlayback])

  const updateTiming = useCallback((next: VoiceTiming) => {
    timing.current = { ...timing.current, ...next }
    setLatency(timing.current)
  }, [])

  const refresh = useCallback(async () => {
    if (!client) return
    const revision = ++reportRevision.current.value
    const result = await client.report()
    if (reportRevision.current.value === revision) setReport(result)
  }, [client])

  useEffect(() => {
    const revision = reportRevision.current
    void refresh().catch(() => {})
    return () => {
      revision.value++
      dispose()
      cache.current = null
    }
  }, [refresh, dispose])

  useEffect(() => {
    return () => {
      dispose()
      cache.current = null
      previousTiming.current = undefined
    }
  }, [conversation, dispose])

  const refreshDevices = async () => {
    const available = await navigator.mediaDevices?.enumerateDevices().catch(() => [])
    setDevices((available ?? []).filter((entry) => entry.kind === 'audioinput'))
  }

  function fail(reason: unknown, fallback: VoiceError = 'connection_lost') {
    setError(reason instanceof ApiError || reason instanceof CaptureError ? reason.code : fallback)
    setBudget(reason instanceof ApiError ? reason.budget : undefined)
    setPhase('error')
  }

  async function save(next: VoiceSettings) {
    if (!client) return false
    setError(null)
    setBudget(undefined)
    try {
      const result = await client.save(next)
      reportRevision.current.value++
      previousTiming.current = undefined
      setReport(result)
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
    latencyOrigin.current = null
    setError(null)
    setBudget(undefined)
    setMonitorFailed(false)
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

  async function start(automatic = false, afterPlayback = false): Promise<Transcribed | null> {
    if (!client || !conversation || !settings.enabled || !sttReady || current.current || audio.current) return null
    setError(null)
    setBudget(undefined)
    setPhase('requesting')
    const controller = new AbortController()
    current.current = controller
    try {
      let gate: SpeechGate | null = null
      const capture = await openRecorder(settings.device, settings, controller.signal, (value) => {
        if (controller.signal.aborted) return
        level(value)
        if (!gate) return
        const wasArmed = gate.armed
        const action = gate.sample(value, performance.now())
        if (!wasArmed && gate.armed) setPhase('listening')
        if (action !== 'continue') recorder.current?.stop(action === 'finish' ? 'silence' : 'idle')
      })
      if (controller.signal.aborted) return null
      recorder.current = capture
      if (automatic) gate = new SpeechGate(performance.now(), settings.sensitivity, afterPlayback)
      setPhase(gate && !gate.armed ? 'settling' : 'listening')
      void refreshDevices()
      timer.current = window.setTimeout(() => capture.stop('limit'), MAX_RECORD_SECONDS * 1000)
      const captured = await capture.result
      if (!captured) {
        if (!controller.signal.aborted) throw new ApiError('voice_audio')
        return null
      }
      const { wav, quality: reading } = captured
      try {
        if (controller.signal.aborted) return null
        setQuality(reading)
        recorder.current = null
        if (gate && !gate.heardSpeech) { setPhase('idle'); return null }
        setPhase('recognizing')
        const sentAt = performance.now()
        latencyOrigin.current = automatic ? sentAt : null
        pendingStt.current = undefined
        let result: Transcribed
        try {
          result = await client.transcribe(conversation, crypto.randomUUID(), wav, controller.signal)
        } finally {
          if (!controller.signal.aborted) {
            pendingStt.current = performance.now() - sentAt
            if (!automatic) setLatency({ sttMs: pendingStt.current })
          }
        }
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
    if (audio.current?.interrupt) {
      audio.current.interrupt()
      return true
    }
    const pending = synthesis.current
    if (!pending || !pending.waiting || pending.controller.signal.aborted) return false
    pending.interrupted = true
    pending.controller.abort()
    setPhase('idle')
    return true
  }

  const speak = useCallback(async (target?: Target, automatic = false, waitForEnd = false, cachedOnly = false): Promise<boolean> => {
    if (!client || !settings.enabled || !ttsReady || current.current) return false
    const key = [target?.conversation, target?.turn, settings.tts, settings.voice, settings.language, target ? '' : locale].join('|')
    const cached = cache.current?.key === key ? cache.current.blob : null
    if (cachedOnly && !cached) return false
    disposePlayback()
    const controller = new AbortController()
    current.current = controller
    const pending = { controller, interrupted: false, waiting: waitForEnd }
    synthesis.current = pending
    setError(null)
    setBudget(undefined)
    setPhase('preparing')
    setMonitorFailed(false)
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
      const sentAt = performance.now()
      let blob = cached
      if (!blob) {
        try {
          blob = await client.speak(crypto.randomUUID(), locale, controller.signal, target && { ...target, automatic })
        } finally {
          if (!controller.signal.aborted) {
            const ttsMs = performance.now() - sentAt
            updateTiming({ ttsMs })
          }
        }
      }
      if (controller.signal.aborted) return pending.interrupted
      cache.current = { key, blob, target }
      const url = URL.createObjectURL(blob)
      const element = new Audio(url)
      element.volume = levels.current?.volume ?? settings.volume
      element.playbackRate = levels.current?.speed ?? settings.speed
      let settle: ((played: boolean) => void) | undefined
      const ended = waitForEnd ? new Promise<boolean>((resolve) => { settle = resolve }) : null
      const interruptPlayback = () => {
        if (controller.signal.aborted || audio.current?.element !== element) return
        pending.interrupted = true
        settle?.(true)
        disposePlayback()
        setPhase('idle')
      }
      audio.current = { element, url, context, settle, interrupt: waitForEnd ? interruptPlayback : undefined }
      let playbackLevel = 0
      if (context?.state === 'running') {
        const source = context.createMediaElementSource(element)
        source.connect(context.destination)
        audio.current.disposeMeter = soundMeter(context, source, (value) => {
          playbackLevel = value
          level(value)
        })
      }
      element.onended = () => {
        settle?.(true)
        disposePlayback()
        setPhase('idle')
      }
      const failPlayback = () => {
        if (audio.current?.element !== element) return
        disposePlayback()
        setError('voice_audio')
        setPhase('error')
      }
      element.onerror = failPlayback
      // A stalled media element must release the hands-free loop and the microphone monitor.
      audio.current.timeout = window.setTimeout(failPlayback, 10_000)
      try {
        await element.play()
      } catch {
        if (audio.current?.element !== element) return pending.interrupted
        throw new CaptureError('audio_unavailable')
      }
      if (!controller.signal.aborted && audio.current?.element === element) {
        window.clearTimeout(audio.current.timeout)
        audio.current.timeout = window.setTimeout(failPlayback, 15 * 60_000)
        setPhase('playing')
        const origin = latencyOrigin.current
        latencyOrigin.current = null
        if (origin !== null && !cached) {
          const firstAudioMs = performance.now() - origin
          updateTiming({ firstAudioMs })
          previousTiming.current = timing.current
        }
        if (waitForEnd && headphoneInterrupt) {
          const monitor = new AbortController()
          audio.current.monitor = monitor
          const gate = new InterruptionGate(settings.sensitivity)
          void openMicMonitor(settings.device, settings, monitor.signal, value => {
            if (!monitor.signal.aborted && gate.sample(value, playbackLevel)) interruptPlayback()
          }).then(() => {
            if (!monitor.signal.aborted) setMonitoring(true)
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
        setBudget(reason instanceof ApiError ? reason.budget : undefined)
        setPhase('error')
      }
      return pending.interrupted
    } finally {
      if (synthesis.current === pending) synthesis.current = null
      if (context && audio.current?.context !== context && context.state !== 'closed') void context.close().catch(() => {})
      if (current.current === controller) {
        current.current = null
        void refresh().catch(() => {})
      }
    }
  }, [client, disposePlayback, locale, settings, ttsReady, headphoneInterrupt, refresh, updateTiming])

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

  function replay() {
    const target = cache.current?.target
    return target?.conversation === conversation && target ? speak(target, false, true, true) : Promise.resolve(false)
  }

  function adjust(command: Exclude<VoiceCommand, 'stop' | 'replay'>) {
    const next = { ...(levels.current ?? { volume: settings.volume, speed: settings.speed }) }
    if (command === 'louder' || command === 'quieter') {
      next.volume = Math.max(0, Math.min(1, Math.round(next.volume * 100 + (command === 'louder' ? 10 : -10)) / 100))
    } else {
      next.speed = Math.max(0.75, Math.min(1.5, Math.round(next.speed * 100 + (command === 'faster' ? 10 : -10)) / 100))
    }
    levels.current = next
    return next
  }

  function resetControls() {
    levels.current = null
    latencyOrigin.current = null
  }

  function beginModelTiming() {
    timing.current = { sttMs: pendingStt.current }
    setLatency(timing.current)
  }

  function modelTiming(llmMs: number, firstTextMs: number | null) {
    updateTiming({ llmMs, firstTextMs: firstTextMs ?? undefined })
  }

  const canRecord = Boolean(client && conversation && settings.enabled &&
    sttReady)
  const canSpeak = Boolean(client && settings.enabled &&
    ttsReady)
  return { report: client ? report : null, phase, error, budget, latency, quality, devices, refreshDevices, save, start, stopRecording, stop, reset, speak, interrupt, canRecord, canSpeak,
    headphoneInterrupt, setHeadphoneInterrupt, monitoring, monitorFailed, replay, adjust, resetControls, beginModelTiming, modelTiming, previousTiming: () => previousTiming.current }
}
