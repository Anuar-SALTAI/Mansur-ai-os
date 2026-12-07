import { useEffect, useRef, useState, type FormEvent } from 'react'
import { cloudConsentModes, isReplyProfile, MOCK_MODEL, replyProfiles, type CloudConsentMode, type ErrorCode, type Limits, type Locale, type ReplyProfile, type Settings } from '../../shared/protocol'
import { copy, errors } from '../i18n'
import { InternetSettingsPanel } from './InternetPanel'
import type { InternetMode, InternetProvider } from '../../shared/internet'
import type { conversationApi } from '../api'
import { BackupPanel } from './BackupPanel'
import { backupLabels } from '../backup-copy'
import { remoteCopy } from '../remote-copy'

function units(value: string, decimals: number) {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(value.trim())
  if (!match || (match[2]?.length ?? 0) > decimals) return null
  const amount = Number(match[1] + (match[2] ?? '').padEnd(decimals, '0'))
  return Number.isSafeInteger(amount) ? amount : null
}

export function SettingsPanel({ locale, model, settings, busy, error, onClose, onCreate, dialogueConsent, onConsentMode,
  onDialogueConsent, onReplyProfile, onLimits, onReconcile, onMemory, onInternet, backup, onBackupChange, onRemote, onDisconnect }: {
  locale: Locale
  model: string
  settings: Settings
  busy: boolean
  error: ErrorCode | null
  onClose: () => void
  onMemory?: () => void
  onRemote?: () => void
  onDisconnect?: () => void
  backup?: ReturnType<typeof conversationApi>['backup']
  onBackupChange: () => void
  onInternet: (mode: InternetMode, provider: InternetProvider, confirmed: boolean) => Promise<boolean>
  onCreate: (model: string, consent: boolean) => Promise<void>
  dialogueConsent: boolean
  onConsentMode: (mode: CloudConsentMode, confirmed: boolean) => Promise<boolean>
  onDialogueConsent?: (allowed: boolean) => Promise<boolean>
  onReplyProfile: (profile: ReplyProfile) => Promise<boolean>
  onLimits: (limits: Limits) => Promise<boolean>
  onReconcile: (id: string, costNanos: number) => Promise<boolean>
}) {
  const t = copy[locale]
  const r = remoteCopy[locale]
  const remote = Boolean(settings.remoteFlags)
  const dialog = useRef<HTMLDialogElement>(null)
  const [chosen, setChosen] = useState<string>(() => settings.models.some(option => option.id === model) ? model : MOCK_MODEL)
  const [profile, setProfile] = useState(settings.replyProfile)
  const [consentMode, setConsentMode] = useState(settings.cloudConsentMode)
  const [standingConsent, setStandingConsent] = useState(false)
  const { billing } = settings
  const [request, setRequest] = useState(String(billing.limits.requestCents / 100))
  const [day, setDay] = useState(String(billing.limits.dayCents / 100))
  const [month, setMonth] = useState(String(billing.limits.monthCents / 100))
  const [chargeId, setChargeId] = useState('')
  const [actual, setActual] = useState('')
  const [verified, setVerified] = useState(false)
  const [showBackup, setShowBackup] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [])

  const money = new Intl.NumberFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 9,
  })
  const usd = (nanos: number | null | undefined) => nanos == null ? '—' : money.format(nanos / 1_000_000_000)
  const selected = settings.models.find(({ id }) => id === chosen)
  const cloudChoice = selected?.provider === 'openai'
  const modeChanged = consentMode !== settings.cloudConsentMode
  const needsStandingConsent = modeChanged && consentMode === 'always'
  const monthUsage = billing.month.usage

  async function saveLimits(event: FormEvent) {
    event.preventDefault()
    const requestCents = units(request, 2)
    const dayCents = units(day, 2)
    const monthCents = units(month, 2)
    setInvalid(requestCents === null || dayCents === null || monthCents === null)
    setSaved(false)
    if (requestCents === null || dayCents === null || monthCents === null) return
    setSaved(await onLimits({ requestCents, dayCents, monthCents }))
  }

  async function reconcile(event: FormEvent) {
    event.preventDefault()
    const cost = units(actual, 9)
    setInvalid(cost === null)
    setSaved(false)
    if (cost === null || !chargeId || !verified) return
    if (await onReconcile(chargeId, cost)) {
      setChargeId('')
      setActual('')
      setVerified(false)
      setSaved(true)
    }
  }

  return (
    <dialog className="mansur-model-panel" aria-labelledby="model-settings-title" ref={dialog} onClose={onClose}>
      <header className="bl-head">
        <h2 className="bl-title" id="model-settings-title">{t.modelSettings}</h2>
        <button type="button" className="bl-btn" onClick={() => dialog.current?.close()}>{t.closeSettings}</button>
      </header>
      <div className="mansur-model-content">
        {onRemote && <button className="bl-btn" type="button" onClick={onRemote}>{r.title}</button>}
        {onDisconnect && <button className="bl-btn" type="button" onClick={onDisconnect}>{r.disconnect}</button>}
        {onMemory && <button className="bl-btn" type="button" onClick={onMemory}>{t.memorySettings}</button>}
        {backup && <details onToggle={(event) => setShowBackup(event.currentTarget.open)}>
          <summary>{backupLabels[locale].title}</summary>
          {showBackup && <BackupPanel locale={locale} client={backup} refreshBudget={onBackupChange} />}
        </details>}
        {!remote && settings.internet && <InternetSettingsPanel locale={locale} value={settings.internet} busy={busy} save={onInternet} />}
        <dl className="mansur-model-grid">
          <dt>{t.currentProvider}</dt><dd>{model === MOCK_MODEL ? 'MockProvider' : 'OpenAI'}</dd>
          <dt>{t.currentModel}</dt><dd>{model}</dd>
          <dt>{t.mode}</dt><dd>{model === MOCK_MODEL ? t.mockMode : t.cloudMode}</dd>
          <dt>{t.connection}</dt><dd>{t[settings.cloud]}</dd>
        </dl>

        <form onSubmit={(event) => {
          event.preventDefault()
          if (selected?.available) void onCreate(chosen, cloudChoice)
        }}>
          <label htmlFor="new-model">{t.newModel}</label>
          <select id="new-model" value={chosen} disabled={busy} onChange={(event) => setChosen(event.target.value)}>
            {settings.models.map((option) => <option key={option.id} value={option.id} disabled={!option.available}>
              {option.provider === 'mock' ? t.mockMode : `OpenAI · ${option.id}`}
            </option>)}
          </select>
          <p>{t.cloudWarning}</p>
          <button type="submit" className="mansur-primary" disabled={busy || !selected?.available}>
            {cloudChoice ? t.newCloudChat : t.newChat}
          </button>
        </form>

        {!remote && <form onSubmit={async (event) => {
          event.preventDefault()
          if (!modeChanged || (needsStandingConsent && !standingConsent)) return
          if (await onConsentMode(consentMode, standingConsent)) setStandingConsent(false)
        }}>
          <label htmlFor="cloud-consent-mode">{t.consentMode}</label>
          <select id="cloud-consent-mode" value={consentMode} disabled={busy} onChange={(event) => {
            const mode = cloudConsentModes.find((option) => option === event.target.value)
            if (mode) setConsentMode(mode)
            setStandingConsent(false)
          }}>
            {cloudConsentModes.map((mode) => <option key={mode} value={mode}>{t[mode]}</option>)}
          </select>
          {modeChanged && <p>{t.switchConsentMode}</p>}
          {needsStandingConsent && <label className="mansur-consent">
            <input type="checkbox" checked={standingConsent} disabled={busy}
              onChange={(event) => setStandingConsent(event.target.checked)} />
            {t.standingConsent}
          </label>}
          <button type="submit" className="bl-btn" disabled={busy || !modeChanged || (needsStandingConsent && !standingConsent)}>
            {t.saveConsentMode}
          </button>
          {settings.cloudConsentMode === 'always' && <button type="button" className="bl-btn" disabled={busy} onClick={async () => {
            if (await onConsentMode('per-message', false)) {
              setConsentMode('per-message')
              setStandingConsent(false)
            }
          }}>{t.revokeStandingConsent}</button>}
          {settings.cloudConsentMode === 'per-conversation' && onDialogueConsent && <button type="button" className="bl-btn"
            disabled={busy} onClick={() => void onDialogueConsent(!dialogueConsent)}>
            {dialogueConsent ? t.revokeDialogueConsent : t.allowDialogueConsent}
          </button>}
        </form>}

        {!remote && <form onSubmit={async (event) => {
          event.preventDefault()
          if (profile !== settings.replyProfile) setSaved(await onReplyProfile(profile))
        }}>
          <label htmlFor="reply-profile">{t.answerLength}</label>
          <select id="reply-profile" value={profile} disabled={busy} onChange={(event) => {
            if (isReplyProfile(event.target.value)) setProfile(event.target.value)
            setSaved(false)
          }}>
            {Object.entries(replyProfiles).map(([id, tokens]) => (
              <option key={id} value={id}>{t[id as ReplyProfile]} · {tokens.toLocaleString(locale === 'kk' ? 'kk-KZ' : 'ru-RU')}</option>
            ))}
          </select>
          <p>{t.answerLengthHint}</p>
          <button type="submit" className="bl-btn" disabled={busy || profile === settings.replyProfile}>{t.saveAnswerLength}</button>
        </form>}

        <section aria-label={t.usage}>
          <h3>{t.usage}</h3>
          <dl className="mansur-model-grid">
            <dt>{t.totalTokens}</dt><dd>{monthUsage.input + monthUsage.output}</dd>
            <dt>{t.inputTokens}</dt><dd>{monthUsage.input}</dd>
            <dt>{t.cachedTokens}</dt><dd>{monthUsage.cached}</dd>
            <dt>{t.cacheWriteTokens}</dt><dd>{monthUsage.cacheWrite30m + monthUsage.cacheWrite12h}</dd>
            <dt>{t.outputTokens}</dt><dd>{monthUsage.output}</dd>
            <dt>{t.reasoningTokens}</dt><dd>{monthUsage.reasoning}</dd>
            <dt>{t.lastCost}</dt><dd>{usd(billing.last?.costNanos)}</dd>
            <dt>{t.dayCost}</dt><dd>{usd(billing.day.costNanos)}</dd>
            <dt>{t.monthCost}</dt><dd>{usd(billing.month.costNanos)}</dd>
            <dt>{t.pendingCost}</dt><dd>{usd(billing.pendingNanos)}</dd>
            {!remote && Boolean(billing.pendingNanos) && <>
              <dt>{t.activeReserve}</dt><dd>{usd(billing.activeReserveNanos)}</dd>
              <dt>{t.unknownReserve}</dt><dd>{usd(billing.unconfirmedReserveNanos)}</dd>
            </>}
            <dt>{t.availableBudget}</dt><dd>{usd(billing.remainingNanos)}</dd>
          </dl>
        </section>

        {!remote && <form onSubmit={saveLimits}>
          <h3>{t.budgetLimits}</h3>
          <div className="mansur-model-limits">
            <label>{t.requestLimit}<input inputMode="decimal" maxLength={8} required disabled={busy}
              value={request} onChange={(event) => setRequest(event.target.value)} /></label>
            <label>{t.dayLimit}<input inputMode="decimal" maxLength={8} required disabled={busy}
              value={day} onChange={(event) => setDay(event.target.value)} /></label>
            <label>{t.monthLimit}<input inputMode="decimal" maxLength={8} required disabled={busy}
              value={month} onChange={(event) => setMonth(event.target.value)} /></label>
          </div>
          <button type="submit" className="bl-btn" disabled={busy}>{t.saveLimits}</button>
        </form>}

        {!remote && billing.pending.length > 0 && <form onSubmit={reconcile}>
          <h3>{t.reconcile}</h3>
          <p>{t.unknownReserveHint}</p>
          <label htmlFor="pending-charge">{t.pendingRequest}</label>
          <select id="pending-charge" value={chargeId} disabled={busy} required onChange={(event) => {
            setChargeId(event.target.value)
            setActual('')
            setVerified(false)
          }}>
            <option value="">—</option>
            {billing.pending.map((charge) => <option key={charge.id} value={charge.id}>
              {new Date(charge.openedAt).toISOString()} · {charge.stage?.toUpperCase() ?? '—'} · {charge.model} · {charge.tariffVersion}
              {' · '}{usd(charge.reservedNanos)} · {charge.providerRequestId ?? charge.id}
            </option>)}
          </select>
          <label>{t.actualCost}<input inputMode="decimal" maxLength={15} value={actual} required disabled={busy}
            onChange={(event) => { setActual(event.target.value); setVerified(false) }} /></label>
          <label className="mansur-consent">
            <input type="checkbox" checked={verified} disabled={busy || !chargeId}
              onChange={(event) => setVerified(event.target.checked)} />
            {t.reconcileConsent}
          </label>
          <button type="submit" className="bl-btn" disabled={busy || !chargeId || !verified}>{t.reconcile}</button>
        </form>}
        {invalid && <p className="mansur-error" role="alert">{t.invalidMoney}</p>}
        {!invalid && error && <p className="mansur-error" role="alert">{errors[locale][error]}</p>}
        {saved && <p role="status">{t.saved}</p>}
      </div>
    </dialog>
  )
}
