import { useEffect, useRef, useState } from 'react'
import { agentRoles, defaultAgentPreferences, type AgentCost } from '../../shared/agents'
import type { AutonomyView, Recurrence, Schedule, ScheduleConfig, ScheduleDetails, ScheduleDraft } from '../../shared/autonomy'
import { researchLink } from '../../shared/internet'
import { publicResearchPlan, researchLanguage } from '../../shared/research-plan'
import { MOCK_MODEL, type ErrorCode, type Locale } from '../../shared/protocol'
import { agentCopy } from '../agent-copy'
import { ApiError, type ScheduleApprovals, type conversationApi } from '../api'
import { autonomyCopy } from '../autonomy-copy'
import { errors } from '../i18n'

type Client = ReturnType<typeof conversationApi>['autonomy']
const off = { confirmed: false, confirmCloud: false, confirmInternet: false, confirmPaid: false }
const minutes = 60_000
const day = 24 * 60 * minutes
type Editor = ScheduleConfig & { id?: string; revision?: number; sourceText: string; resume?: boolean }

function wall(now: number, zone: string) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now).replace(' ', 'T')
}

function initial(view: AutonomyView, conversation: string, locale: Locale, draft?: ScheduleDraft): Editor {
  const wallNow = wall(view.now + 2 * minutes, view.zone)
  const baseline = new Date(wallNow + 'Z')
  let firstLocal = wallNow
  if (draft?.date) firstLocal = draft.date + 'T' + (draft.time ?? wallNow.slice(11))
  else if (draft?.time || draft?.weekday !== undefined) {
    const at = new Date(baseline)
    if (draft.weekday !== undefined) at.setUTCDate(at.getUTCDate() + (draft.weekday + 7 - at.getUTCDay()) % 7)
    const time = draft.time ?? wallNow.slice(11)
    firstLocal = at.toISOString().slice(0, 10) + 'T' + time
    if (firstLocal < wallNow) {
      at.setUTCDate(at.getUTCDate() + (draft.weekday === undefined ? 1 : 7))
      firstLocal = at.toISOString().slice(0, 10) + 'T' + time
    }
  }
  return { conversation, locale, goal: draft?.goal ?? '', recurrence: draft?.recurrence ?? 'once',
    firstLocal, expiresLocal: wall(view.now + 30 * day, view.zone), intervalMinutes: draft?.intervalMinutes ?? 60,
    models: { ...defaultAgentPreferences.models }, cloud: false, sources: [], sourceText: '', condition: '',
    priority: 1, budgetCents: 0, totalCents: 0 }
}

export function AutonomyPanel({ client, locale, conversation, draft, limit, onClose, onUpdate, remote }: {
  client: Client; locale: Locale; conversation?: string; draft?: ScheduleDraft; limit: number
  onClose: () => void; onUpdate: () => void
  remote?: boolean
}) {
  const t = autonomyCopy[locale]
  const agents = agentCopy[locale]
  const dialog = useRef<HTMLDialogElement>(null)
  const [view, setView] = useState<AutonomyView>()
  const [editor, setEditor] = useState<Editor>()
  const [approvals, setApprovals] = useState<ScheduleApprovals>(off)
  const [error, setError] = useState<ErrorCode>()
  const [pending, setPending] = useState(false)
  const [selected, setSelected] = useState<string>()
  const [detail, setDetail] = useState<ScheduleDetails>()
  const [remove, setRemove] = useState<string>()
  const appliedDraft = useRef(false)

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let mounted = true
    let reading = false
    async function load() {
      if (reading) return
      reading = true
      try {
        const next = await client.view()
        if (!mounted) return
        setView(next)
        if (draft && conversation && !appliedDraft.current) {
          setEditor(initial(next, conversation, locale, draft))
          appliedDraft.current = true
        }
        if (selected) {
          const result = await client.details(selected)
          if (mounted) setDetail(result)
        }
      } catch (problem) { if (mounted) setError(problem instanceof ApiError ? problem.code : 'connection_lost') }
      finally { reading = false }
    }
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    return () => { mounted = false; clearInterval(timer) }
  }, [client, conversation, draft, locale, selected])

  async function apply(work: () => Promise<AutonomyView>, close = false) {
    setPending(true)
    setError(undefined)
    try {
      setView(await work())
      if (close) { setEditor(undefined); setApprovals(off) }
      onUpdate()
    } catch (problem) { setError(problem instanceof ApiError ? problem.code : 'connection_lost') }
    finally { setPending(false) }
  }

  function edit(schedule: Schedule, resume = false) {
    setApprovals(off)
    setEditor({ ...schedule, sourceText: schedule.sources.join('\n'), resume,
      firstLocal: view && schedule.nextAt !== null && schedule.nextAt >= view.now ? wall(schedule.nextAt, view.zone) :
        view ? wall(view.now + 2 * minutes, view.zone) : schedule.firstLocal })
  }

  const patch = (change: Partial<Editor>) => {
    setApprovals(off)
    setEditor((current) => current && { ...current, ...change })
  }
  const cloud = !!editor && Object.values(editor.models).some((model) => model !== MOCK_MODEL)
  const web = Boolean(editor?.publicQuery?.trim() || editor?.sourceText.trim())
  const paid = cloud || Boolean(editor?.publicQuery?.trim() && view?.internet.provider === 'brave')
  const eligible = !!editor && approvals.confirmed && (!cloud || approvals.confirmCloud) &&
    (!web || approvals.confirmInternet) && (!paid || approvals.confirmPaid) && !view?.halted
  const projection = editor?.goal && view?.internet.mode !== 'off' && !editor.sourceText.trim() && !editor.publicQuery ?
    publicResearchPlan(editor.goal, researchLanguage(editor.goal, locale))?.queries[0]?.target : undefined
  const number = new Intl.NumberFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', { maximumFractionDigits: 9 })
  const money = ({ spent, held }: AgentCost) => t.spent + ' ' + number.format(spent / 1e9) + ' USD · ' + t.held + ' ' + number.format(held / 1e9) + ' USD'
  const time = (value: number | null) => value === null ? t.none : new Date(value).toLocaleString(locale === 'kk' ? 'kk-KZ' : 'ru-RU',
    { timeZone: view?.zone, dateStyle: 'short', timeStyle: 'short' })
  const label = (key: keyof ScheduleApprovals, text: string) => <label className="mansur-check"><input type="checkbox" checked={approvals[key]}
    onChange={(e) => setApprovals({ ...approvals, [key]: e.target.checked })} /><span>{text}</span></label>
  const link = (url: string, caption = url) => {
    const safe = researchLink(url)
    return safe ? <a href={safe.href} target="_blank" rel="noopener noreferrer" key={url}>{caption}</a> : null
  }

  return <dialog ref={dialog} onClose={onClose} className="mansur-model-panel mansur-agent-panel" aria-labelledby="mansur-autonomy-title">
    <header className="bl-head"><h2 className="bl-title" id="mansur-autonomy-title">{t.title}</h2>
      <button type="button" className="bl-btn" onClick={() => dialog.current?.close()}>{t.close}</button></header>
    <div className="mansur-model-content mansur-autonomy">
      {error && <p role="alert" className="mansur-error">{errors[locale][error]}</p>}
      {view?.halted && <p role="status">{t.halted}</p>}
      {view && <p>{t.timeZone} · {view.zone}. {t.server}</p>}
      {!conversation && <p>{t.selectChat}</p>}
      {view && conversation && !editor && <button type="button" className="bl-btn" onClick={() => { setApprovals(off); setEditor(initial(view, conversation, locale)) }}>{t.create}</button>}
      {editor && <form onSubmit={(e) => {
        e.preventDefault()
        if (!eligible || pending) return
        if (editor.resume && editor.id && editor.revision !== undefined) {
          const { id, revision } = editor
          void apply(() => client.resume(id, revision, approvals), true)
        } else {
          const { sourceText, resume: _resume, ...config } = editor
          void apply(() => client.save({ ...config, cloud, publicQuery: config.publicQuery?.trim() || undefined,
            sources: sourceText.split('\n').map((line) => line.trim()).filter(Boolean) }, approvals), true)
        }
      }}>
        <fieldset disabled={pending || editor.resume}>
          <label>{t.goal}<textarea aria-label={t.goal} required maxLength={3000} value={editor.goal} onChange={(e) => patch({ goal: e.target.value })} /></label>
          <div className="mansur-schedule-fields">
            <label>{t.first}<input type="datetime-local" required value={editor.firstLocal} onChange={(e) => patch({ firstLocal: e.target.value })} /></label>
            <label>{t.expires}<input type="datetime-local" required value={editor.expiresLocal} onChange={(e) => patch({ expiresLocal: e.target.value })} /></label>
            <label>{t.recurrence}<select value={editor.recurrence} onChange={(e) => patch({ recurrence: e.target.value as Recurrence })}>
              {(['once', 'daily', 'weekly', 'interval'] as const).map((key) => <option key={key} value={key}>{t[key]}</option>)}</select></label>
            {editor.recurrence === 'interval' && <label>{t.intervalMinutes}<input type="number" min={5} max={1440} required value={editor.intervalMinutes}
              onChange={(e) => patch({ intervalMinutes: Number(e.target.value) })} /></label>}
            <label>{t.priority}<select value={editor.priority} onChange={(e) => patch({ priority: Number(e.target.value) as Editor['priority'] })}>
              {t.priorities.map((text, index) => <option key={text} value={index}>{text}</option>)}</select></label>
            <label>{t.budget}<input type="number" min={0} max={limit} required value={editor.budgetCents} onChange={(e) => patch({ budgetCents: Number(e.target.value) })} /></label>
            <label>{t.total}<input type="number" min={editor.budgetCents} max={remote ? 0 : 100000} required value={editor.totalCents} onChange={(e) => patch({ totalCents: Number(e.target.value) })} /></label>
          </div>
          {!remote && <details><summary>{t.models}</summary>
            {agentRoles.map((role) => <label key={role}>{agents[role]}<select value={editor.models[role]}
              onChange={(e) => patch({ models: { ...editor.models, [role]: e.target.value } })}>
              {view?.models.map(({ id, available }) => <option key={id} value={id} disabled={!available}>{id}</option>)}</select></label>)}
          </details>}
          {!remote && (view?.internet.mode !== 'off' || web) && <details open={web || !!projection || undefined}><summary>{t.tools}</summary>
            <label>{t.publicQuery}<input value={editor.publicQuery ?? ''} maxLength={140} disabled={!!editor.sourceText.trim()}
              onChange={(e) => patch({ publicQuery: e.target.value })} /></label>
            {projection && <button type="button" className="bl-btn" onClick={() => patch({ publicQuery: projection })}>{agents.suggest} · {projection}</button>}
            <label>{t.sources}<textarea value={editor.sourceText} disabled={!!editor.publicQuery?.trim()}
              onChange={(e) => patch({ sourceText: e.target.value, condition: e.target.value.trim() ? editor.condition : '' })} /></label>
            {editor.sourceText.trim() && <label>{t.condition}<input value={editor.condition} maxLength={160} onChange={(e) => patch({ condition: e.target.value })} /></label>}
            <p>{t.conditionHint}</p>
          </details>}
        </fieldset>
        {label('confirmed', t.approve)}
        {cloud && label('confirmCloud', t.allowCloud)}
        {web && label('confirmInternet', t.allowInternet)}
        {paid && label('confirmPaid', t.allowPaid)}
        <div className="mansur-voice-controls">
          <button type="submit" className="bl-btn" disabled={!eligible || pending}>{editor.resume ? t.resume : t.save}</button>
          <button type="button" className="bl-btn" onClick={() => setEditor(undefined)}>{t.reset}</button>
        </div>
      </form>}
      <section aria-label={t.schedule}><h3>{t.schedule}</h3>
        {view?.schedules.length === 0 && <p>{t.noSchedules}</p>}
        {view?.schedules.map((item) => <article key={item.id}>
          <strong>{item.goal}</strong>
          <p>{t.state[item.state]} · {t[item.recurrence]} · {t.next} {time(item.nextAt)} · {t.expires} {time(item.expiresAt)}</p>
          <p>{money(item.cost)}</p>
          {item.problem && <p>{errors[locale][item.problem]}</p>}
          <div className="mansur-voice-controls">
            {(!remote || !item.cloud && !item.sources.length && !item.publicQuery && !item.totalCents) && <>
              <button type="button" className="bl-btn" disabled={pending} onClick={() => edit(item)}>{t.edit}</button>
              {item.state === 'paused' && item.nextAt !== null && <button type="button" className="bl-btn" disabled={pending} onClick={() => edit(item, true)}>{t.resume}</button>}
            </>}
            {item.state === 'active' && <button type="button" className="bl-btn" disabled={pending} onClick={() => void apply(() => client.control('pause', item.id))}>{t.pause}</button>}
            <button type="button" className="bl-btn" disabled={pending} onClick={() => setRemove(item.id)}>{t.remove}</button>
          </div>
          {remove === item.id && <div role="alertdialog" aria-label={t.remove}><p>{t.confirmRemove}</p>
            <button type="button" className="bl-btn" onClick={() => { setRemove(undefined); void apply(() => client.control('delete', item.id), true) }}>{t.remove}</button>
            <button type="button" className="bl-btn" onClick={() => setRemove(undefined)}>{t.close}</button>
          </div>}
        </article>)}
      </section>
      <section aria-label={t.notice}><h3>{t.notice}{view?.unread ? ' · ' + view.unread : ''}</h3>
        {!!view?.unread && <button type="button" className="bl-btn" disabled={pending} onClick={() => void apply(() => client.control('read'))}>{t.read}</button>}
        {view?.notices.map((item) => <article key={item.id}>
          <button type="button" className="bl-btn" onClick={() => { setSelected(item.run); setDetail(undefined) }}>{t.notices[item.kind]} · {item.goal} · {time(item.at)}</button>
          {item.sources.map((source) => <p key={source}>{link(source)}</p>)}
        </article>)}
      </section>
      <section aria-label={t.history}><h3>{t.history}</h3>
        {view?.runs.map((run) => <article key={run.id}>
          <strong>{run.goal}</strong><p>{time(run.scheduledAt)} · {t.state[run.state]}{run.missed > 1 ? ' × ' + run.missed : ''}
            {run.role && ' · ' + agents[run.role]}{run.phase && ' · ' + agents[run.phase]}</p>
          <p>{money(run.cost)}</p>
          {run.problem && <p>{errors[locale][run.problem]}</p>}
          {run.task && <button type="button" className="bl-btn" onClick={() => { setSelected(run.id); setDetail(undefined) }}>{t.detail}</button>}
          {run.state === 'running' && run.task && <button type="button" className="bl-btn" disabled={pending} onClick={() => void apply(() => client.control('cancel', run.id))}>{t.cancel}</button>}
        </article>)}
      </section>
      {detail && <section aria-label={t.detail}><h3>{detail.run.goal}</h3>
        {detail.task?.report && <><p>{detail.task.report.summary}</p>
          {detail.task.report.findings?.map(({ heading, detail: finding }, index) => <p key={index}><strong>{heading}</strong> {finding}</p>)}
          {[...detail.task.report.steps ?? [], ...detail.task.report.risks ?? [], detail.task.report.recommendation, detail.task.report.newRole].filter(Boolean)
            .map((text, index) => <p key={index}>{text}</p>)}
          {detail.task.report.claims.map(({ id, quote }, index) => <p key={index}>[{id}] {quote}</p>)}
        </>}
        {detail.task?.evidence.map(({ id, source }) => <p key={id}>[{id}] {link(source.url, source.title)}</p>)}
      </section>}
    </div>
  </dialog>
}
