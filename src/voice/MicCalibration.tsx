import { useCallback, useEffect, useRef, useState } from 'react'
import type { Locale } from '../../shared/protocol'
import type { SpeechSensitivity, VoiceSettings } from '../../shared/voice'
import type { AudioQuality } from './audioQuality'
import { suggestSensitivity } from './calibration'
import { sampleMicrophone } from './capture'
import { voiceLabels } from './labels'

type Sample = Awaited<ReturnType<typeof sampleMicrophone>>
type Kind = 'noise' | 'speech'
type Reading = { key: string; kind: Kind; sample: Sample; label: string }

export function MicCalibration({ locale, settings, quality, disabled, apply, onBusy }: {
  locale: Locale
  settings: VoiceSettings
  quality?: AudioQuality
  disabled: boolean
  apply: (mode: SpeechSensitivity) => void
  onBusy: (busy: boolean) => void
}) {
  const t = voiceLabels[locale]
  const [readings, setReadings] = useState<Reading[]>([])
  const [active, setActive] = useState<Kind | null>(null)
  const [error, setError] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const cancel = useCallback(() => pending.current?.abort(), [])
  const key = JSON.stringify([settings.device, settings.autoGain, settings.noiseSuppression])
  const noise = readings.find((entry) => entry.key === key && entry.kind === 'noise')?.sample
  const speech = readings.find((entry) => entry.key === key && entry.kind === 'speech')?.sample
  const suggested = noise && speech ? suggestSensitivity(noise.rms, speech.rms, Math.max(noise.peak, speech.peak)) : undefined
  const formatFlag = (value?: boolean | string) => {
    if (typeof value === 'string') return value
    return value === undefined ? '—' : value ? t.processingOn : t.processingOff
  }

  useEffect(() => {
    const hide = () => { if (document.hidden) cancel() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', cancel)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', cancel)
      cancel()
    }
  }, [cancel])

  async function measure(kind: Kind) {
    if (disabled || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setActive(kind)
    onBusy(true)
    setError(false)
    try {
      const sample = await sampleMicrophone(settings.device, settings, controller.signal)
      const label = `AGC ${formatFlag(settings.autoGain)} · ${t.noiseReduction} ${formatFlag(settings.noiseSuppression)}`
      setReadings((entries) => [{ key, kind, sample, label },
        ...entries.filter((entry) => entry.key !== key || entry.kind !== kind)].slice(0, 4))
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      pending.current = null
      setActive(null)
      onBusy(false)
    }
  }

  return <fieldset className="mansur-mic-calibration">
    <legend>{t.calibration}</legend>
    <p>{t.calibrationHint}</p>
    <div className="mansur-voice-controls">
      <button className="bl-btn" type="button" disabled={disabled || active !== null} onClick={() => void measure('noise')}>{t.noise}</button>
      <button className="bl-btn" type="button" disabled={disabled || active !== null} onClick={() => void measure('speech')}>{t.speech}</button>
      {active && <button className="bl-btn" type="button" onClick={cancel}>{t.cancel}</button>}
      {active && <output>{active === 'noise' ? t.measureQuiet : t.measureSpeech}</output>}
    </div>
    {error && <p role="alert">{t.calibrationFailed}</p>}
    {readings.length > 0 && <table>
      <thead><tr><th>{t.calibrationSample}</th><th>RMS</th><th>{t.peak}</th><th>AGC / {t.noiseReduction} / AEC</th></tr></thead>
      <tbody>{readings.map(({ key, kind, sample, label }) =>
        <tr key={key + kind}><th scope="row">{kind === 'noise' ? t.noise : t.speech}<br />{label}</th>
          <td>{sample.rms.toFixed(3)}</td>
          <td>{Math.round(sample.peak * 100)}% {sample.peak >= 0.98 && t.clipping}</td>
          <td>{formatFlag(sample.autoGainControl)} / {formatFlag(sample.noiseSuppression)} / {formatFlag(sample.echoCancellation)}</td>
        </tr>)}</tbody>
    </table>}
    {quality && <div>
      <p>{t.audioQuality} · {quality.durationMs} {t.ms} · {t.captureEnd[quality.end]}
        {quality.capped && ` · ${t.limitedAudio}`}</p>
      <p>{t.edges} · {quality.leadingMs ?? '—'} / {quality.trailingMs ?? '—'} {t.ms}
        {' · '}{t.peak} {Math.round(quality.peak * 100)}% · {t.clippedShare} {(quality.clipping * 100).toFixed(2)}%</p>
      <p>AGC {formatFlag(quality.track.autoGainControl)} · {t.noiseReduction} {formatFlag(quality.track.noiseSuppression)}
        {' · '}AEC {formatFlag(quality.track.echoCancellation)}
        {quality.track.sampleRate && ` · ${quality.track.sampleRate} Hz`}
        {quality.track.channelCount && ` · ${t.channels} ${quality.track.channelCount}`}</p>
      <p>{t.qualityHint}</p>
    </div>}
    {noise && speech && (suggested
      ? <button className="bl-btn" type="button" disabled={active !== null} onClick={() => apply(suggested)}>
        {t.useSensitivity} {t.sensitivityNames[suggested]}
      </button>
      : <p>{t.sensitivityUncertain}</p>)}
  </fieldset>
}
