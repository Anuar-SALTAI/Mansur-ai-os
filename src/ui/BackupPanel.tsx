import { useEffect, useState } from 'react'
import { validPassphrase, type BackupManifest, type BackupPolicy, type BackupReport, type BackupRequest, type BackupTarget } from '../../shared/backup'
import type { Locale } from '../../shared/protocol'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'
import { backupLabels } from '../backup-copy'

type Client = ReturnType<typeof conversationApi>['backup']
type Prepared = { ticket: string; manifest: BackupManifest; expiresAt: number }

export function BackupPanel({ locale, client, refreshBudget }: { locale: Locale; client: Client; refreshBudget: () => void }) {
  const t = backupLabels[locale]
  const [report, setReport] = useState<BackupReport>()
  const [policy, setPolicy] = useState<BackupPolicy>()
  const [target, setTarget] = useState<BackupTarget>('local')
  const [selected, setSelected] = useState('')
  const [phrase, setPhrase] = useState('')
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const [pending, setPending] = useState(false)
  const [prepared, setPrepared] = useState<Prepared>()
  const [confirmed, setConfirmed] = useState(false)
  const [cost, setCost] = useState('')
  const [financeConfirmed, setFinanceConfirmed] = useState(false)
  const [restoring, setRestoring] = useState(false)

  useEffect(() => {
    let visible = true
    async function refresh() {
      try {
        const value = await client.call({ action: 'report' })
        if ('report' in value && visible) setReport(value.report)
      } catch {
        if (visible) setProblem(t.unavailable)
      }
    }
    void refresh()
    const timer = setInterval(() => { void refresh() }, 20_000)
    return () => { visible = false; clearInterval(timer) }
  }, [client, t.unavailable])

  const perform = (request: BackupRequest) => {
    setPending(true)
    setProblem('')
    setNotice('')
    if ('passphrase' in request) setPhrase('')
    void client.call(request).then((result) => {
      if ('report' in result) {
        setReport(result.report)
        if (request.action === 'policy') setPolicy(undefined)
        if (request.action === 'create' && request.targets.every((key) => !result.report.problems[key])) setNotice(t.created)
      } else if ('archive' in result) {
        setNotice(t.verified)
        void client.call({ action: 'report' }).then((value) => { if ('report' in value) setReport(value.report) }).catch(() => {})
      } else if ('ticket' in result) {
        setPrepared(result)
        setConfirmed(false)
      } else if ('restartRequired' in result) {
        setRestoring(true)
        setNotice(t.restart)
      }
    }, (reason: unknown) => {
      setProblem(reason instanceof ApiError && reason.problem ? t[reason.problem] : t.unavailable)
    }).finally(() => setPending(false))
  }

  if (!report) return <p role="status">{problem || t.loading}</p>
  const editing = policy ?? report.policy
  const location = report.locations.find(({ id }) => id === target)
  const locationProblem = report.problems[target]
  const chosen = location?.archives.find(({ id }) => id === selected)
  const disabled = pending || report.busy || restoring
  const formatter = new Intl.DateTimeFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', { dateStyle: 'short', timeStyle: 'short' })
  const date = (time: number) => time ? formatter.format(time) : '—'
  const latest = report.locations.flatMap(({ archives }) => archives).reduce((last, item) =>
    item.verifiedAt ? Math.max(last, item.createdAt) : last, 0)
  const amount = Number(cost.trim().replace(',', '.'))
  const costNanos = Math.round(amount * 1e9)
  const validCost = /^\d{1,6}(?:[.,]\d{1,9})?$/u.test(cost.trim()) && Number.isSafeInteger(costNanos)

  return <section className="mansur-backup" aria-label={t.title}>
    {problem && <p className="mansur-error" role="alert">{problem}</p>}
    {notice && <p role="status">{notice}</p>}
    <p>{t.last} · {date(latest)}</p>
    {report.restoredAt && <p>{t.restored} · {date(report.restoredAt)}</p>}
    {report.restoreProblem && <p role="alert">{t.restoreFailed} · {t[report.restoreProblem]}</p>}
    {report.missed.length > 0 && <p role="status">{t.missed} · {report.missed.map((key) => t[key]).join(', ')}</p>}
    <p>{report.unlocked ? t.unlocked : t.locked}</p>
    <label>{t.passphrase}<input type="password" autoComplete="new-password" maxLength={256} value={phrase}
      onChange={(event) => setPhrase(event.target.value)} disabled={disabled} /></label>
    <div className="mansur-voice-controls">
      <button type="button" className="bl-btn" disabled={disabled || !validPassphrase(phrase)}
        onClick={() => perform({ action: 'unlock', passphrase: phrase })}>{t.unlock}</button>
      {report.unlocked && <button type="button" className="bl-btn" disabled={disabled} onClick={() => {
        setPrepared(undefined)
        perform({ action: 'lock' })
      }}>{t.lock}</button>}
    </div>
    <label>{t.location}<select aria-label={t.location} value={target} disabled={disabled} onChange={(event) => {
      const found = report.locations.find(({ id }) => id === event.target.value)
      if (found) setTarget(found.id)
      setSelected('')
      setPrepared(undefined)
    }}>{report.locations.map(({ id, available }) => <option key={id} value={id}>{t[id]}{available ? '' : ` · ${t.unavailable}`}</option>)}</select></label>
    {location && <div>
      <p className="mansur-backup-path">{location.path}</p>
      {target !== 'local' && location.separateVolume === false && <p>{t.sameVolume}</p>}
      {target === 'offsite' && <p>{t.sync}</p>}
      {locationProblem && <p role="status">{t[locationProblem]}</p>}
      <button type="button" className="bl-btn" disabled={disabled || !report.unlocked || !location.available}
        onClick={() => perform({ action: 'create', targets: [target] })}>{t.create}</button>
      <label>{t.archive}<select aria-label={t.archive} value={selected} disabled={disabled} onChange={(event) => {
        setSelected(event.target.value)
        setPrepared(undefined)
      }}>
        <option value="">—</option>
        {location.archives.map((item) => <option key={item.id} value={item.id}>
          {date(item.createdAt)} · {item.id.slice(0, 8)} · {(item.bytes / (1024 * 1024)).toFixed(2)} MiB · {item.verifiedAt ? t.verified : t.unchecked}
        </option>)}
      </select></label>
    </div>}
    {chosen && <div>
      <small>{chosen.appVersion || '—'} · {t.schema} {chosen.schemaVersion || '—'} · {t.verifiedAt} {date(chosen.verifiedAt ?? 0)}</small>
      <div className="mansur-voice-controls">
        <button type="button" className="bl-btn" disabled={disabled || !validPassphrase(phrase)}
          onClick={() => perform({ action: 'verify', target, id: chosen.id, passphrase: phrase })}>{t.verify}</button>
        <button type="button" className="bl-btn" disabled={disabled || !validPassphrase(phrase)}
          onClick={() => perform({ action: 'prepare', target, id: chosen.id, passphrase: phrase })}>{t.restore}</button>
      </div>
    </div>}
    {prepared && !restoring && <section className="mansur-backup-confirm">
      <p>{t.preview} · {date(prepared.manifest.createdAt)} · {prepared.manifest.appVersion} · {t.schema} {prepared.manifest.schemaVersion}</p>
      <label><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />{t.confirm}</label>
      <button type="button" className="bl-btn" disabled={disabled || !confirmed} onClick={() =>
        perform({ action: 'restore', ticket: prepared.ticket, confirmed: true })}>{t.confirmRestore}</button>
    </section>}
    <details>
      <summary>{t.configure}</summary>
      <label><input type="checkbox" checked={editing.automatic} onChange={(event) => setPolicy({ ...editing, automatic: event.target.checked })} />{t.automatic}</label>
      <label>{t.retention}<input type="number" min={1} max={365} value={editing.retentionDays}
        onChange={(event) => setPolicy({ ...editing, retentionDays: Number(event.target.value) })} /></label>
      {report.locations.map(({ id }) => <label key={id}><input type="checkbox" checked={editing.targets.includes(id)}
        onChange={(event) => setPolicy({ ...editing, targets: event.target.checked ? [...editing.targets, id] : editing.targets.filter((key) => key !== id) })} />{t[id]}</label>)}
      <button type="button" className="bl-btn" disabled={disabled || !policy || !editing.targets.length || editing.retentionDays < 1 || editing.retentionDays > 365}
        onClick={() => perform({ action: 'policy', policy: editing })}>{t.save}</button>
    </details>
    {report.finance && <section className="mansur-backup-confirm">
      <p role="status">{t.finance} · {date(report.finance.archivedAt)}</p>
      <label>{t.cost}<input inputMode="decimal" maxLength={17} value={cost} onChange={(event) => setCost(event.target.value)} /></label>
      <label><input type="checkbox" checked={financeConfirmed} onChange={(event) => setFinanceConfirmed(event.target.checked)} />{t.financeConfirm}</label>
      <button type="button" className="bl-btn" disabled={disabled || !financeConfirmed || !validCost} onClick={() => {
        setPending(true)
        setProblem('')
        void client.finance(costNanos, financeConfirmed).then(() => {
          setReport((previous) => previous && { ...previous, finance: undefined })
          setCost('')
          setFinanceConfirmed(false)
          refreshBudget()
        }, (reason: unknown) => {
          setProblem(reason instanceof ApiError && reason.code === 'backup_finance' ? t.pendingCharges :
            reason instanceof ApiError ? errors[locale][reason.code] : t.unavailable)
        }).finally(() => setPending(false))
      }}>{t.reconcile}</button>
    </section>}
  </section>
}
