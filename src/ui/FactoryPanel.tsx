import { useEffect, useRef, useState } from 'react'
import type { AgentCost } from '../../shared/agents'
import type { FactoryCommand, FactoryDetail, FactoryPassport, FactoryView } from '../../shared/factory'
import { MOCK_MODEL, type Locale } from '../../shared/protocol'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'
import { factoryCopy } from '../factory-copy'

type Client = ReturnType<typeof conversationApi>['factory']
type TextField = 'name' | 'specialization' | 'purpose' | 'benefit' | 'instructions'
type ListField = 'responsibilities' | 'boundaries' | 'quality' | 'suspendWhen'
const textFields: [TextField, number][] = [['name', 75], ['specialization', 220], ['purpose', 460], ['benefit', 460], ['instructions', 1600]]
const listFields: ListField[] = ['responsibilities', 'boundaries', 'quality', 'suspendWhen']
const academyFields = ['competencies', 'exercises', 'examCriteria'] as const
const lines = (text: string) => text.replace(/\r/gu, '').split('\n')

function PassportFields({ value, update, view, locale }: {
  value: FactoryPassport; update: (value: FactoryPassport) => void; view: FactoryView; locale: Locale
}) {
  const t = factoryCopy[locale]
  const patch = (field: Partial<FactoryPassport>) => update({ ...value, ...field })
  return <>
    {textFields.map(([key, max]) => <label key={key}>{t[key]}
      <textarea rows={key === 'instructions' ? 4 : 2} maxLength={max} value={value[key]}
        onChange={(event) => patch({ [key]: event.target.value })} />
    </label>)}
    {listFields.map((key) => <label key={key}>{t[key]}
      <textarea rows={3} maxLength={1920} value={value[key].join('\n')} onChange={(event) => patch({ [key]: lines(event.target.value) })} />
    </label>)}
    <p>{t.trialScope}</p>
    <fieldset>
      <legend>{t.models}</legend>
      {view.models.map(({ id }) => <label className="mansur-check" key={id}>
        <input type="checkbox" checked={value.models.includes(id)} onChange={(event) => patch({
          models: event.target.checked ? [...value.models, id] : value.models.filter((model) => model !== id),
        })} />{id}
      </label>)}
      <label className="mansur-check"><input type="checkbox" checked={value.transfer.includes('trial-input')}
        onChange={(event) => patch({ transfer: event.target.checked ? ['trial-input'] : [] })} />{t.cloudPassport}</label>
      <label>{t.budget}<input type="number" min={0} step={1} value={value.budgetCents} onChange={(event) => patch({ budgetCents: Number(event.target.value) })} /></label>
    </fieldset>
    <fieldset>
      <legend>{t.academy}</legend>
      <label>{t.version}<input maxLength={30} value={value.academy.version}
        onChange={(event) => patch({ academy: { ...value.academy, version: event.target.value } })} /></label>
      {academyFields.map((key) => <label key={key}>{t[key]}
        <textarea rows={3} maxLength={1920} value={value.academy[key].join('\n')}
          onChange={(event) => patch({ academy: { ...value.academy, [key]: lines(event.target.value) } })} />
      </label>)}
    </fieldset>
  </>
}

function PassportRead({ passport, locale }: { passport: FactoryPassport; locale: Locale }) {
  const t = factoryCopy[locale]
  const rows = [...textFields.map(([field]) => [t[field], passport[field]]),
    ...listFields.map((field) => [t[field], passport[field].join(' · ')]),
    [t.models, passport.models.join(' · ')], [t.tools, passport.tools.join(' · ')], [t.scopes, passport.dataScopes.join(' · ')],
    [t.transfer, passport.transfer.join(' · ') || '—'], [t.budget, passport.budgetCents], [t.academy, passport.academy.version],
    ...academyFields.map((field) => [t[field], passport.academy[field].join(' · ')])]
  return <dl className="mansur-model-grid">{rows.map(([label, value]) => <div className="mansur-factory-row" key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
}

export function FactoryPanel({ client, locale, remote, onClose }: {
  client: Client; locale: Locale; remote: boolean; onClose: () => void
}) {
  const t = factoryCopy[locale]
  const dialog = useRef<HTMLDialogElement>(null)
  const [view, setView] = useState<FactoryView>()
  const [detail, setDetail] = useState<FactoryDetail>()
  const [selected, setSelected] = useState('')
  const [draft, setDraft] = useState<{ id: string; revision?: number; version?: string; passport: FactoryPassport }>()
  const [need, setNeed] = useState('')
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const [task, setTask] = useState('')
  const [expected, setExpected] = useState('')
  const [model, setModel] = useState(MOCK_MODEL as string)
  const [budget, setBudget] = useState(0)
  const [consent, setConsent] = useState(false)
  const watchingWork = Boolean(view?.trials.active || view?.production.active)
  const number = new Intl.NumberFormat(locale === 'ru' ? 'ru-RU' : 'kk-KZ', { maximumFractionDigits: 9 })
  const money = (cost: AgentCost) => `${t.spent} ${number.format(cost.spent / 1e9)} USD · ${t.held} ${number.format(cost.held / 1e9)} USD`
  const explain = (error: unknown) => errors[locale][error instanceof ApiError ? error.code : 'connection_lost']

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let live = true
    let pending = false
    async function load() {
      if (pending) return
      pending = true
      try {
        const next = await client.view()
        const target = selected && !remote ? await client.detail(selected) : undefined
        if (live) { setView(next); setDetail(target) }
      } catch (error) { if (live) setProblem(errors[locale][error instanceof ApiError ? error.code : 'connection_lost']) }
      finally { pending = false }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, watchingWork ? 1800 : 12_000)
    return () => { live = false; window.clearInterval(timer) }
  }, [client, locale, remote, selected, watchingWork])

  async function act(work: () => Promise<void>) {
    setBusy(true)
    setProblem('')
    setNotice('')
    try { await work(); setView(await client.view()); if (selected) setDetail(await client.detail(selected)) }
    catch (error) { setProblem(explain(error)) }
    finally { setBusy(false) }
  }
  const send = (command: FactoryCommand, completed?: () => void) => void act(async () => {
    await client.manage(command)
    completed?.()
  })
  const card = detail?.card
  const current = detail?.versions.find(({ version }) => version === card?.version)
  const active = detail?.trials.find(({ state }) => state === 'running')
  const archive = view?.proposals.find(({ id }) => id === draft?.id)
  const prepare = (id: string) => {
    setDetail(undefined); setSelected(id); setTask(''); setExpected(''); setConsent(false); setModel(MOCK_MODEL); setBudget(0); setDraft(undefined)
  }
  const saveDraft = (approve = false) => {
    if (!draft) return
    const passport = { ...draft.passport,
      responsibilities: draft.passport.responsibilities.filter(Boolean), boundaries: draft.passport.boundaries.filter(Boolean),
      quality: draft.passport.quality.filter(Boolean), suspendWhen: draft.passport.suspendWhen.filter(Boolean),
      academy: { ...draft.passport.academy, competencies: draft.passport.academy.competencies.filter(Boolean),
        exercises: draft.passport.academy.exercises.filter(Boolean), examCriteria: draft.passport.academy.examCriteria.filter(Boolean) },
    }
    send(draft.revision !== undefined
      ? { action: approve ? 'approve' : 'edit', id: draft.id, revision: draft.revision, passport, confirmed: true }
      : { action: 'revise', id: draft.id, version: draft.version!, passport, confirmed: true }, () => { setDraft(undefined); setNotice(t.saved) })
  }

  return <dialog ref={dialog} className="mansur-model-panel mansur-agent-panel" aria-labelledby="factory-title" onClose={onClose}>
    <header className="bl-head"><h2 className="bl-title" id="factory-title">Agent Factory</h2>
      <button type="button" className="bl-btn" onClick={() => dialog.current?.close()}>{t.close}</button></header>
    <div className="mansur-model-content">
      {problem && <p className="mansur-error" role="alert">{problem}</p>}
      {notice && <p role="status">{notice}</p>}
      <section aria-label={t.registry}>
        <h3>{t.registry}</h3>
        {view && <p>{money(view.cost)} · {t.active} {view.trials.active + view.production.active} · {t.pending} {view.pending}</p>}
        {view?.agents.map((entry) => <div key={entry.id} className="mansur-voice-controls">
          {remote ? <strong>{entry.name}</strong> : <button type="button" className="bl-btn" aria-pressed={selected === entry.id}
            onClick={() => prepare(entry.id)}>{entry.name}</button>}
          <span>{entry.specialization} · v{entry.version} · {t[entry.state]}{entry.model && ' · ' + entry.model} · {money(entry.cost)}</span>
        </div>)}
      </section>
      <form onSubmit={(event) => { event.preventDefault(); void act(async () => {
        const result = await client.propose(need, locale)
        setNotice(result.existing ? t.existing : t.saved); setNeed('')
      }) }}>
        <label>{t.propose}<input required maxLength={220} value={need} onChange={(event) => setNeed(event.target.value)} /></label>
        <button className="bl-btn" disabled={busy}>{t.send}</button>
      </form>
      {remote && <p>{t.localOnly}</p>}
      {!remote && view && <section aria-label={t.proposals}>
        <h3>{t.proposals}</h3>
        {view.proposals.map((item) => <p key={item.id}>
          <button type="button" className="bl-btn" onClick={() => setDraft({ id: item.id, passport: item.passport, revision: item.revision })}>{item.passport.name}</button>
          {' · ' + t[item.state]} · {item.reason}
        </p>)}
      </section>}
      {!remote && draft && view && <section aria-label={t.passport}>
        <h3>{t.passport}</h3>
        {archive && archive.state !== 'proposed' ? <PassportRead passport={draft.passport} locale={locale} /> :
          <form onSubmit={(event) => { event.preventDefault(); saveDraft() }}>
            <PassportFields value={draft.passport} update={(passport) => setDraft({ ...draft, passport })} view={view} locale={locale} />
            <div className="mansur-voice-controls">
              <button className="bl-btn" disabled={busy}>{t.save}</button>
              {draft.revision !== undefined && <>
                <button type="button" className="bl-btn" disabled={busy} onClick={() => saveDraft(true)}>{t.approve}</button>
                <button type="button" className="bl-btn" disabled={busy} onClick={() =>
                  send({ action: 'reject', id: draft.id, revision: draft.revision!, confirmed: true }, () => setDraft(undefined))}>{t.reject}</button>
              </>}
              <button type="button" className="bl-btn" onClick={() => setDraft(undefined)}>{t.close}</button>
            </div>
          </form>}
      </section>}
      {!remote && card && current && <section aria-label={t.assignments}>
        <h3>{card.name} · {t.assignments}</h3>
        <p>{t.active} {card.active} · {money(card.cost)}</p>
        <details><summary>{t.history}</summary>
          {detail.versions.map((version) => <details key={version.version}><summary>v{version.version} · {new Date(version.createdAt).toLocaleDateString(locale)}</summary>
            <PassportRead passport={version.passport} locale={locale} /></details>)}
        </details>
        {!card.builtin && (card.state === 'preparation' || card.state === 'paused') && <button type="button" className="bl-btn"
          onClick={() => setDraft({ id: card.id, version: card.version, passport: current.passport })}>{t.revise}</button>}
        {!card.builtin && card.state !== 'retired' && <div className="mansur-voice-controls">
          {(['pause', 'resume', 'isolate', 'retire'] as const).filter((action) => action === 'retire' ||
            action === 'pause' && card.state === 'preparation' || action === 'resume' && card.state === 'paused' ||
            action === 'isolate' && (card.state === 'preparation' || card.state === 'paused')).map((action) =>
            <button key={action} type="button" className="bl-btn" disabled={busy} onClick={() =>
              send({ action, id: card.id, version: card.version, confirmed: true })}>{t[action]}</button>)}
        </div>}
        {active && <button type="button" className="bl-btn" disabled={busy}
          onClick={() => send({ action: 'cancel', assignment: active.id, confirmed: true })}>{t.cancel}</button>}
        {card.state === 'preparation' && !active && <form onSubmit={(event) => { event.preventDefault(); send({
          action: 'trial', id: card.id, version: card.version, assignment: crypto.randomUUID(), model, task, expected, locale,
          budgetCents: model === MOCK_MODEL ? 0 : budget, cloud: model !== MOCK_MODEL && consent, confirmed: true,
        }, () => { setTask(''); setConsent(false) }) }}>
          <label>{t.model}<select value={model} onChange={(event) => { setModel(event.target.value); setConsent(false) }}>
            {!current.passport.models.includes(model) && <option value={model} disabled>{t.chooseModel}</option>}
            {current.passport.models.map((value) => <option key={value} value={value} disabled={!view?.models.find((item) => item.id === value)?.available}>{value}</option>)}
          </select></label>
          <label>{t.testInput}<textarea required rows={3} maxLength={2400} value={task} onChange={(event) => setTask(event.target.value)} /></label>
          <label>{t.expected}<input maxLength={240} value={expected} onChange={(event) => setExpected(event.target.value)} /></label>
          {model !== MOCK_MODEL && <>
            <label>{t.budget}<input type="number" min={1} step={1} max={current.passport.budgetCents} value={budget} onChange={(event) => setBudget(Number(event.target.value))} /></label>
            <label className="mansur-check"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />{t.cloudTrial}</label>
          </>}
          <button className="bl-btn" disabled={busy || view?.halted || Boolean(view?.trials.active) ||
            !current.passport.models.includes(model) || model !== MOCK_MODEL && (!consent || !budget)}>{t.run}</button>
        </form>}
        {detail.trials.map((trial) => <details key={trial.id}><summary>v{trial.recipient.version} · {trial.model} · {t[trial.state]} · {money(trial.cost)}</summary>
          <p>{trial.task}</p>
          {trial.result && <>
            <p>{trial.result.answer}</p><p>{trial.result.limitations}</p>
            {trial.result.evidence.length > 0 && <ul>{trial.result.evidence.map((item, index) => <li key={index}>{item}</li>)}</ul>}
            {trial.expected && <p>{t.expected} · {trial.expected} · {trial.result.criterionMet ? t.met : t.unmet}</p>}
          </>}
          {trial.error && <p>{errors[locale][trial.error]}</p>}
          <small>{trial.sender.id} v{trial.sender.version} → {trial.recipient.id} v{trial.recipient.version} · {trial.id}</small>
        </details>)}
        {detail.production.map((item, index) => <p key={index}>{item.task} · v{item.version} · {item.phase} · {item.model} · {t[item.state]}</p>)}
      </section>}
      {!remote && view && <details><summary>{t.audit}</summary>
        {view.events.map((event, index) => <p key={index}>{new Date(event.at).toLocaleString(locale)} · {t[event.actor]} · {t[event.kind]} · {event.agent}
          {event.version && ' · v' + event.version}{event.assignment && ' · ' + event.assignment}</p>)}
      </details>}
    </div>
  </dialog>
}
