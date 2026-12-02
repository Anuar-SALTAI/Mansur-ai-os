import { useEffect, useRef, useState } from 'react'
import type { Locale } from '../../shared/protocol'
import { defaultVoice, maleVoices, type VoiceSettings } from '../../shared/voice'
import { errors } from '../i18n'
import { useStore } from '../store'
import { budgetMessage } from './budget'
import { MicCalibration } from './MicCalibration'
import { voiceLabels } from './labels'
import type { useVoice, VoiceError } from './useVoice'

type Voice = ReturnType<typeof useVoice>

function voiceError(locale: Locale, error: VoiceError) {
  switch (error) {
    case 'microphone_denied':
    case 'microphone_missing':
    case 'audio_unavailable':
    case 'playback_blocked':
      return voiceLabels[locale][error]
    default:
      return errors[locale][error]
  }
}

export function VoiceStatus({ locale, voice, micLocked, paused }: { locale: Locale; voice: Voice; micLocked?: boolean; paused?: boolean }) {
  const rms = useStore((state) => state.audioLevel)
  const t = voiceLabels[locale]
  return <>
    <output className="mansur-voice-status" data-voice-phase={voice.phase} aria-live="polite">
      <span className="mansur-wave" aria-hidden="true">
        {[0.55, 0.85, 1, 0.7, 0.5].map((gain) =>
          <i key={gain} style={{ transform: `scaleY(${0.16 + rms * gain * 0.84})` }} />)}
      </span>
      {(micLocked || voice.monitoring) ? (micLocked ? t.micOffStatus : t.micListening) : t[voice.phase]}
      {paused && !micLocked && ` · ${t.pausedStatus}`}
    </output>
    {voice.monitorFailed && <p className="mansur-error" role="status">{t.monitorFailed}</p>}
    {voice.error && <p className="mansur-error" role="alert">{voice.error === 'budget_limit' ? budgetMessage(locale, voice.budget) : voiceError(locale, voice.error)}</p>}
  </>
}

export function VoicePanel({ locale, voice, micLocked, handsFree, paused, onToggleMic, onTogglePause, onBeforeSave, close }: {
  locale: Locale; voice: Voice; micLocked: boolean; handsFree: boolean; paused: boolean
  onToggleMic: () => void; onTogglePause: () => void; onBeforeSave: () => void; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState(() => ({ ...defaultVoice, ...voice.report?.settings }))
  const [saving, setSaving] = useState(false)
  const [calibrating, setCalibrating] = useState(false)
  const [headphones, setHeadphones] = useState(voice.headphoneInterrupt)
  const t = voiceLabels[locale]
  const currency = new Intl.NumberFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', { maximumFractionDigits: 9 })
  useEffect(() => { dialog.current?.showModal() }, [])
  function set<K extends keyof VoiceSettings>(key: K, value: VoiceSettings[K]) {
    setDraft((current) => ({ ...current, [key]: value }))
  }
  return <dialog ref={dialog} className="mansur-model-panel mansur-voice-panel" aria-labelledby="voice-settings" onClose={close}>
    <header className="bl-head">
      <h2 id="voice-settings" className="bl-title">{t.title}</h2>
      <button className="bl-btn" type="button" onClick={close}>{t.close}</button>
    </header>
    <div className="mansur-voice-controls">
      <button className="bl-btn" type="button" disabled={calibrating} onClick={onToggleMic}>{micLocked ? t.allowMic : t.disableMic}</button>
      {handsFree && <button className="bl-btn" type="button" onClick={onTogglePause}>{paused ? t.resumeDialogue : t.pauseDialogue}</button>}
    </div>
    {paused && <p>{t.pausedExplain}</p>}
    <form className="mansur-voice-form" onSubmit={async (event) => {
      event.preventDefault()
      onBeforeSave()
      setSaving(true)
      if (await voice.save(draft)) {
        voice.setHeadphoneInterrupt(headphones)
        close()
      } else setSaving(false)
    }}>
      <label><input type="checkbox" checked={draft.enabled} onChange={(event) => set('enabled', event.target.checked)} />{t.enabled}</label>
      <label>{t.mic}
        <select value={draft.device} disabled={calibrating} onChange={(event) => set('device', event.target.value)}>
          <option value="">{t.system}</option>
          {draft.device && !voice.devices.some(({ deviceId }) => deviceId === draft.device) && <option value={draft.device}>{t.mic}</option>}
          {voice.devices.filter(({ deviceId }) => deviceId).map((item, index) =>
            <option key={item.deviceId} value={item.deviceId}>{item.label || `${t.mic} ${index + 1}`}</option>)}
        </select>
      </label>
      <button className="bl-btn" type="button" onClick={() => void voice.refreshDevices()}>{t.devices}</button>
      <label>{t.language}
        <select value={draft.language} onChange={(event) => set('language', event.target.value as VoiceSettings['language'])}>
          <option value="auto" disabled={draft.stt === 'azure'}>{t.auto}</option><option value="kk">Қазақша</option><option value="ru">Русский</option>
        </select>
      </label>
      <label>{t.stt}
        <select value={draft.stt} onChange={(event) => { const stt = event.target.value as VoiceSettings['stt']; setDraft(current => ({ ...current, stt, language: stt === 'azure' && current.language === 'auto' ? locale : current.language })) }}>
          <option value="mock">{t.mock}</option><option value="openai" disabled={!voice.report?.available.openai}>OpenAI · gpt-transcribe</option>
          <option value="azure" disabled={!voice.report?.available.azureStt}>Azure Speech (KK / RU)</option>
          <option value="elevenlabs" disabled={!voice.report?.available.elevenStt}>ElevenLabs · Scribe v3</option>
        </select>
      </label>
      <label>{t.tts}
        <select value={draft.tts} onChange={(event) => set('tts', event.target.value as VoiceSettings['tts'])}>
          <option value="mock">{t.mock}</option><option value="azure" disabled={!voice.report?.available.azure}>Microsoft Azure Speech</option>
          <option value="elevenlabs" disabled={!voice.report?.available.elevenTts}>ElevenLabs · Adi (v4)</option>
        </select>
      </label>
      <label>{t.voice}
        <select disabled={draft.tts === 'elevenlabs'} value={draft.voice} onChange={(event) => set('voice', event.target.value as VoiceSettings['voice'])}>
          <option value="auto">{t.auto}</option>
          {maleVoices.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      <label><input type="checkbox" checked={draft.autoplay} onChange={(event) => set('autoplay', event.target.checked)} />{t.autoplay}</label>
      <label>{t.speed} · {draft.speed}×
        <input type="range" min={0.75} max={1.5} step={0.05} value={draft.speed}
          onChange={(event) => set('speed', event.target.valueAsNumber)} />
      </label>
      <label>{t.volume} · {Math.round(draft.volume * 100)}%
        <input type="range" min={0} max={1} step={0.05} value={draft.volume}
          onChange={(event) => set('volume', event.target.valueAsNumber)} />
      </label>
      <label>{t.sensitivity}
        <select value={draft.sensitivity} onChange={(event) => set('sensitivity', event.target.value as VoiceSettings['sensitivity'])}>
          <option value="high">{t.sensitivityHigh}</option>
          <option value="normal">{t.sensitivityNormal}</option>
          <option value="low">{t.sensitivityLow}</option>
        </select>
      </label>
      <label><input type="checkbox" checked={draft.autoGain} disabled={calibrating}
        onChange={(event) => set('autoGain', event.target.checked)} />AGC</label>
      <label><input type="checkbox" checked={draft.noiseSuppression} disabled={calibrating}
        onChange={(event) => set('noiseSuppression', event.target.checked)} />{t.noiseReduction}</label>
      <MicCalibration locale={locale} settings={draft} quality={voice.quality} apply={(mode) => set('sensitivity', mode)} onBusy={setCalibrating}
        disabled={handsFree || micLocked || calibrating || !['idle', 'stopped', 'error'].includes(voice.phase)} />
      <label><input type="checkbox" checked={headphones} onChange={(event) => setHeadphones(event.target.checked)} />{t.headphoneInterrupt}</label>
      <p>{t.interruptHint}</p>
      <p>{t.handsFreeHint}</p>
      <p>{t.standbyUnavailable}</p>
      <p>{t.limit}</p>
      <p>{t.cloud}</p>
      <label><input type="checkbox" checked={draft.audioConsent}
        onChange={(event) => set('audioConsent', event.target.checked)} />{t.audioConsent}</label>
      <label><input type="checkbox" checked={draft.synthesisConsent}
        onChange={(event) => set('synthesisConsent', event.target.checked)} />{t.synthesisConsent}</label>
      <label><input type="checkbox" checked={draft.azureAudioConsent}
        onChange={(event) => set('azureAudioConsent', event.target.checked)} />{t.azureAudioConsent}</label>
      <label><input type="checkbox" checked={draft.elevenAudioConsent}
        onChange={(event) => set('elevenAudioConsent', event.target.checked)} />{t.elevenAudioConsent}</label>
      <label><input type="checkbox" checked={draft.elevenSynthesisConsent}
        onChange={(event) => set('elevenSynthesisConsent', event.target.checked)} />{t.elevenSynthesisConsent}</label>
      <button className="mansur-primary" type="submit" disabled={saving || calibrating}>{t.save}</button>
    </form>
    <section className="mansur-voice-form">
      <p>{t.test}</p>
      <div className="mansur-voice-controls">
        <button className="bl-btn" type="button" disabled={handsFree || calibrating || !voice.canSpeak || voice.phase === 'preparing' || voice.phase === 'playing'}
          onClick={() => void voice.speak()}>{t.preview}</button>
        {!handsFree && (voice.phase === 'preparing' || voice.phase === 'playing') &&
          <button className="bl-btn" type="button" onClick={voice.stop}>{t.stop}</button>}
        <VoiceStatus locale={locale} voice={voice} micLocked={micLocked} paused={paused} />
      </div>
      {voice.report && <>
        <table>
          <caption>{t.costs} · {t.periodCost}</caption>
          <thead><tr><th>{t.stage}</th><th>{t.confirmedCost}</th><th>{t.estimatedCost}</th><th>{t.reserved}</th></tr></thead>
          <tbody>{(['stt', 'text', 'tts'] as const).map((stage) => {
            const cost = voice.report!.costs[stage]
            const amount = (nanos: number) => currency.format(nanos / 1e9)
            return <tr key={stage}><th scope="row">{t[stage]}</th>
              <td>{amount(cost.confirmedDay)} / {amount(cost.confirmedMonth)}</td>
              <td>{amount(cost.estimatedDay)} / {amount(cost.estimatedMonth)}</td>
              <td>{amount(cost.reserved)}</td>
            </tr>
          })}</tbody>
        </table>
        <p>{t.costHint}</p>
      </>}
      {Object.keys(voice.latency).length > 0 && <section className="mansur-voice-latency">
        <h3>{t.timings}</h3>
        <dl>
          {([
            [t.stt, voice.latency.sttMs], [t.firstText, voice.latency.firstTextMs], [t.modelTime, voice.latency.llmMs],
            [t.tts, voice.latency.ttsMs], [t.firstSound, voice.latency.firstAudioMs],
          ] as const).filter(([, time]) => time !== undefined).map(([name, time]) =>
            <div key={name}><dt>{name}</dt><dd>{Math.round(time ?? 0)} {t.ms}</dd></div>)}
        </dl>
        <p>{t.timingHint}</p>
      </section>}
    </section>
  </dialog>
}
