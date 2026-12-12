import { useEffect, useRef, useState } from 'react'
import { agentRoles, defaultAgentPreferences, type AgentPreferences, type AgentControl, type AgentCost, type AgentRequest, type AgentTask, type AgentView } from '../../shared/agents'
import { researchLink, researchTargetLimit } from '../../shared/internet'
import { publicResearchPlan, researchLanguage } from '../../shared/research-plan'
import { MOCK_MODEL, type ErrorCode, type Locale } from '../../shared/protocol'
import { agentCopy } from '../agent-copy'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'
import type { RemoteFlags } from '../../shared/remote'
import { SystemDiagnostics } from './SystemDiagnostics'
import { KnowledgePanel } from './KnowledgePanel'
import { suggestedAlternatives } from '../../shared/knowledge'
import { knowledgeCopy } from '../knowledge-copy'

type Client = ReturnType<typeof conversationApi>['agents']

export function AgentPanel({ locale, client, conversation, initialGoal, cloudDialogue, internet, canUseMemory, limitCents, preferences, initialTask, onStarted, onClose, onFactory, onAcademy, onAccountability, remote, academy }: {
  locale: Locale; client: Client; conversation?: string; initialGoal: string; cloudDialogue: boolean; internet: boolean;
  canUseMemory: boolean; limitCents: number; preferences?: AgentPreferences; initialTask?: string; onStarted?: () => void; onClose: () => void
  remote?: RemoteFlags
  onFactory?: () => void
  onAcademy?: () => void
  onAccountability?: () => void
  academy?: ReturnType<typeof conversationApi>['academy']
}) {
  const t = agentCopy[locale]
  const k = knowledgeCopy[locale]
  const dialog = useRef<HTMLDialogElement>(null)
  const attempt = useRef<{ key: string; id: string }>(undefined)
  const [view, setView] = useState<AgentView>()
  const [task, setTask] = useState<AgentTask>()
  const [selected, setSelected] = useState(initialTask ?? '')
  const [goal, setGoal] = useState(initialGoal.slice(0, 3000))
  const [query, setQuery] = useState('')
  const [browser,setBrowser] = useState(false)
  const [fallback,setFallback] = useState(false)
  const [alternate,setAlternate] = useState('')
  const [identity,setIdentity] = useState('')
  const [revised,setRevised] = useState('')
  const [effective,setEffective] = useState('')
  const [library, setLibrary] = useState(false)
  const [document, setDocument] = useState<string>()
  const [memory, setMemory] = useState(false)
  const [cloud, setCloud] = useState(false)
  const [policy, setPolicy] = useState(preferences ?? defaultAgentPreferences)
  const [approved, setApproved] = useState(false)
  const [models, setModels] = useState<AgentRequest['models']>(!remote || remote.cloud ? preferences?.models ?? defaultAgentPreferences.models : defaultAgentPreferences.models)
  const [cents, setCents] = useState(preferences?.budgetCents ?? 0)
  const [hours, setHours] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<ErrorCode>()
  const suggested = internet && !query.trim() ? publicResearchPlan(goal, researchLanguage(goal, locale))?.queries[0]?.target : undefined
  const hasCloud = Object.values(models).some((item) => item !== MOCK_MODEL)
  const direct = /^https?:\/\//iu.test(query.trim())
  const candidates=alternate.split('\n').map((item)=>item.trim()).filter(Boolean)
  const authorizedFallback=direct && !remote && fallback
  const alternatives=direct ? suggestedAlternatives(query.trim()) : undefined

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let mounted = true
    let inFlight = false
    async function load() {
      if (inFlight) return
      inFlight = true
      try {
        const status = await client.view()
        const id = selected || status.active || status.tasks[0]?.id
        const current = id ? await client.detail(id) : undefined
        if (mounted) { setView(status); setTask(current) }
      } catch (error) {
        if (mounted) setProblem(error instanceof ApiError ? error.code : 'connection_lost')
      } finally { inFlight = false }
    }
    void load()
    const timer = setInterval(() => { void load() }, 1250)
    return () => { mounted = false; clearInterval(timer) }
  }, [client, selected])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setProblem(undefined)
    try { await action() }
    catch (error) { setProblem(error instanceof ApiError ? error.code : 'connection_lost') }
    finally { setBusy(false) }
  }
  const control = (next: AgentControl) => void run(async () => { setView(await client.control(next)) })
  const number = new Intl.NumberFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', { maximumFractionDigits: 9 })
  const money = ({ spent, held }: AgentCost) => t.costs + ' ' + number.format(spent / 1e9) + ' USD · ' + t.held + ' ' + number.format(held / 1e9) + ' USD'
  const taskError = (code: ErrorCode) => code === 'output_token_limit' ? t.agentTokenLimit :
    code === 'response_limit' ? t.agentTextLimit : errors[locale][code]
  const savePolicy = () => void run(async () => {
    setPolicy(await client.preferences({ ...policy, models, budgetCents: cents }, approved))
    setApproved(false)
  })
  const blockers = [
    !view && k.startLoading,
    (busy || view?.active) && k.startBusy,
    view?.halted && k.startHalted,
    !conversation && t.openDialogue,
    !goal.trim() && k.startGoal,
    (internet && (direct ? !researchLink(query.trim()) : query.trim().length>140) ||
      authorizedFallback && (!identity.trim() || candidates.length<1 || candidates.length>3 || candidates.some((item)=>researchLink(item)?.protocol!=='https:'))) && k.startSource,
    hasCloud && (!cloud || !cloudDialogue) && k.startConsent,
    hasCloud && cents<=0 || !Number.isInteger(cents) || cents<0 || cents>limitCents ? k.startBudget : false,
    hasCloud && view && !Object.values(models).every((model)=>view.models.some((item)=>item.id===model && item.available)) && k.startModel,
    view?.roles.some(({state})=>state!=='active') && k.startRole+' '+view.roles.filter(({state})=>state!=='active').map(({id,state})=>t[id]+' · '+t[state]).join(', '),
  ].filter(Boolean)
  const enabled = blockers.length===0

  return <dialog ref={dialog} onClose={onClose} className="mansur-model-panel mansur-agent-panel" aria-labelledby="mansur-agents-title">
    <header className="bl-head"><h2 className="bl-title" id="mansur-agents-title">{t.title}</h2>
      <button type="button" className="bl-btn" onClick={() => dialog.current?.close()}>{t.close}</button>
    </header>
    <div className="mansur-model-content">
      {onAccountability && <button type="button" className="bl-btn" onClick={onAccountability}>{locale==='ru' ? 'Ответственность агентов' : 'Агенттердің жауапкершілігі'}</button>}
      {onAcademy && <button type="button" className="bl-btn" onClick={onAcademy}>Agent Academy</button>}
      {onFactory && <button type="button" className="bl-btn" onClick={onFactory}>Agent Factory</button>}
      {!remote && <button type="button" className="bl-btn" aria-expanded={library} onClick={()=>{setLibrary(!library);setDocument(undefined)}}>{k.library}</button>}
      {!remote && <SystemDiagnostics client={client} locale={locale}/>}
      {library && !remote && <KnowledgePanel client={client} academy={academy} locale={locale} selected={document} onSelect={setDocument} halted={Boolean(view?.halted)} />}
      {problem && <p className="mansur-error" role="alert">{errors[locale][problem]}</p>}
      {view && <p>{t.owner} · {money(view.ownerCost)}</p>}
      {view?.halted && <p role="status">{t.halt}</p>}
      <section aria-label={t.controls}>
        {view?.roles.map((role) => <p key={role.id}>{t[role.id]} · {role.version} · {t[role.state]}
          {role.until && <> · {new Date(role.until).toLocaleString(locale === 'kk' ? 'kk-KZ' : 'ru-RU')}</>}</p>)}
        {!remote && <details>
          <summary>{t.controls}</summary>
          <label>{t.hours}<select aria-label={t.hours} value={hours} onChange={(event) => setHours(event.target.value)}>
            <option value="">{t.perpetual}</option><option value="24">{t.oneDay}</option><option value="168">{t.oneWeek}</option>
          </select></label>
          {view?.roles.map(({ id, state }) => <div key={id} className="mansur-voice-controls" aria-label={t[id]}>
            <span>{t[id]}</span>
            <button type="button" className="bl-btn" disabled={busy} onClick={() =>
              control({ action: 'activate', role: id, hours: hours ? Number(hours) : undefined })}>{t.activate}</button>
            <button type="button" className="bl-btn" disabled={busy || state !== 'active'}
              onClick={() => control({ action: 'pause', role: id })}>{t.pause}</button>
            <button type="button" className="bl-btn" disabled={busy || state === 'revoked'}
              onClick={() => control({ action: 'revoke', role: id })}>{t.revoke}</button>
          </div>)}
        </details>}
        {view && (!remote || !view.halted) && <button type="button" className="bl-btn" disabled={busy}
          onClick={() => control({ action: view.halted ? 'resume' : 'stop' })}>{view.halted ? t.resume : t.stop}</button>}
        {view?.active && <button type="button" className="bl-btn" disabled={busy}
          onClick={() => { if (view.active) control({ action: 'cancel', id: view.active }) }}>{t.cancel}</button>}
      </section>
      {!remote && <details><summary>{t.preferences}</summary>
      {agentRoles.map((role) => <label key={role}>{t[role]}
        <select aria-label={t.preferences + ' · ' + t[role]} value={models[role]}
          onChange={(event) => setModels({ ...models, [role]: event.target.value })}>
          {view?.models.map((model) => <option key={model.id} value={model.id}>{model.id}</option>)}
        </select>
      </label>)}
      <label>{t.budget}<input aria-label={t.preferences + ' · ' + t.budget} type="number" min={0} max={limitCents} step={1}
        value={cents} onChange={(event) => setCents(Number(event.target.value))} /></label>
      <label>{t.mode}<select aria-label={t.mode} value={policy.mode}
        onChange={(event) => setPolicy({ ...policy, mode: event.target.value as AgentPreferences['mode'] })}>
        <option value="manual">{t.manual}</option><option value="suggest">{t.suggestAgents}</option><option value="auto">{t.auto}</option>
      </select></label>
      <label>{t.strategy}<select aria-label={t.strategy} value={policy.strategy}
        onChange={(event) => setPolicy({ ...policy, strategy: event.target.value as AgentPreferences['strategy'] })}>
        <option value="manual">{t.manual}</option><option value="adaptive">{t.adaptive}</option>
      </select></label>
      {policy.strategy === 'adaptive' && <label className="mansur-check"><input type="checkbox" checked={policy.allowTerra}
        onChange={(event) => setPolicy({ ...policy, allowTerra: event.target.checked })} /> {t.allowTerra}</label>}
      {policy.mode === 'auto' && <>
        <label className="mansur-check"><input type="checkbox" checked={policy.autoCloud} onChange={(event) => setPolicy({ ...policy, autoCloud: event.target.checked })} /> {t.autoCloud}</label>
        <label className="mansur-check"><input type="checkbox" checked={policy.autoWeb} onChange={(event) => setPolicy({ ...policy, autoWeb: event.target.checked })} /> {t.autoWeb}</label>
      </>}
      <label className="mansur-check"><input type="checkbox" checked={approved} onChange={(event) => setApproved(event.target.checked)} /> {t.approvePrefs}</label>
      <button className="bl-btn" type="button" onClick={savePolicy} disabled={busy || !approved}>{t.savePreferences}</button>
    </details>}
      <details open={!task}>
        <summary>{t.newTask}</summary>
        {!conversation ? <p>{t.openDialogue}</p> : <form onSubmit={(event) => {
          event.preventDefault()
          if (!enabled || !conversation) return
          void run(async () => {
            const payload = { conversation, goal, locale, publicQuery: internet && !direct ? query.trim() || undefined : undefined,
              publicUrls: internet && direct ? [query.trim()] : undefined,
              browser: internet && direct && !remote && browser ? true as const : undefined,
              fallback: internet && authorizedFallback ? {urls:candidates,identifier:identity.trim(),revised:revised||undefined,effective:effective||undefined} : undefined,
              memory: canUseMemory && memory, cloud, models, budgetCents: cents, adaptive: policy.strategy === 'adaptive' ? true as const : undefined }
            const key = JSON.stringify(payload)
            if (attempt.current?.key !== key) attempt.current = { key, id: globalThis.crypto.randomUUID() }
            const result = await client.start({ ...payload, id: attempt.current.id })
            setSelected(result.id)
            setBrowser(false)
            setFallback(false)
            onStarted?.()
            setTask(await client.detail(result.id))
            attempt.current = undefined
          })
        }}>
          <label>{t.goal}<textarea required maxLength={3000} rows={3} value={goal} onChange={(event) => setGoal(event.target.value)} /></label>
          {internet ? <><label>{t.publicQuery}<input maxLength={researchTargetLimit} value={query} onChange={(event) => {
            setQuery(event.target.value)
            setBrowser(false)
            setFallback(false)
          }} aria-describedby="agent-source-hint" /></label>
            {suggested && <button className="bl-btn" type="button" onClick={() => setQuery(suggested)}>{t.suggest}</button>}
            <p id="agent-source-hint">{direct ? k.direct : t.webHint+' '+k.urlHint}</p>
            {direct && !remote && <details><summary>{k.readerOptions}</summary>
              <label className="mansur-check"><input type="checkbox" checked={browser} onChange={(event)=>setBrowser(event.target.checked)} /> {k.browser}</label>
              {browser && <p>{k.browserHint}</p>}
              <label className="mansur-check"><input type="checkbox" checked={fallback} onChange={(event)=>setFallback(event.target.checked)} /> {k.useFallback}</label>
              {fallback && <>
                {alternatives && <button type="button" className="bl-btn" onClick={()=>{setAlternate(alternatives.urls.join('\n'));setIdentity(alternatives.identifier)}}>{k.suggestFallback}</button>}
                <label>{k.alternate}<textarea rows={3} maxLength={3000} value={alternate} onChange={(event)=>setAlternate(event.target.value)} /></label>
                <label>{k.identifier}<input maxLength={46} value={identity} onChange={(event)=>setIdentity(event.target.value)} /></label>
                <label>{k.expectedRevision}<input type="date" value={revised} onChange={(event)=>setRevised(event.target.value)} /></label>
                <label>{k.expectedEffective}<input type="date" value={effective} onChange={(event)=>setEffective(event.target.value)} /></label>
              </>}
            </details>}</> : <p>{t.webOff}</p>}
          {canUseMemory && <label className="mansur-check"><input type="checkbox" checked={memory} onChange={(event) => setMemory(event.target.checked)} /> {t.useMemory}</label>}
          {cloudDialogue && (!remote || remote.cloud) && <details>
            <summary>{t.model}</summary>
            {agentRoles.map((role) => <label key={role}>{t[role]}
              <select aria-label={t[role]} value={models[role]} onChange={(event) => setModels({ ...models, [role]: event.target.value })}>
                {view?.models.map((model) => <option key={model.id} value={model.id} disabled={!model.available}>{model.id}</option>)}
              </select>
            </label>)}
            {hasCloud && <label className="mansur-check"><input type="checkbox" checked={cloud} onChange={(event) => setCloud(event.target.checked)} /> {t.cloud}</label>}
          </details>}
          <label>{t.budget}<input type="number" min={0} max={limitCents} step={1}
            value={cents} onChange={(event) => setCents(Number(event.target.value))} /></label>
          <small>{t.max} · {limitCents}</small>
          {!enabled && <p id="agent-start-reasons" role="status">{blockers.join(' ')}</p>}
          <button className="bl-btn" disabled={!enabled} aria-describedby={!enabled ? 'agent-start-reasons' : undefined} type="submit">{t.start}</button>
        </form>}
      </details>
      {Boolean(view?.tasks.length) && <label>{t.choose}<select aria-label={t.choose} value={selected || task?.id || ''}
        onChange={(event) => setSelected(event.target.value)}>
        {view?.tasks.map((item) => <option key={item.id} value={item.id}>{item.goal.slice(0, 90)} · {t[item.state]}</option>)}
      </select></label>}
      {task && <section aria-label={t.report}>
        <h3>{task.goal}</h3>
        <p role="status">{t[task.state]} · {money(task.cost)}</p>
        {task.research && <div><p>{k.outcome} · {k[task.research.outcome]}</p>
          {task.research.failures.length>0 && <details><summary>{k.readFailures} · {task.research.failures.length}</summary>
            <ul>{task.research.failures.map(({target,reason,status},index)=><li key={index}>{target && <>{target} · </>}{k[reason]}{status && <> · HTTP {status}</>}</li>)}</ul>
          </details>}
          {!remote && task.research.documents.map((item)=><button type="button" key={item.id} className="bl-btn"
            onClick={()=>{setLibrary(true);setDocument(item.id)}}>{k.readDocument} · {item.title}</button>)}
        </div>}
        {task.error && <p className="mansur-error">{taskError(task.error)}</p>}
        {task.plan?.summary && <p>{t.plan} · {task.plan.summary}</p>}
        <details open={task.state === 'failed' || undefined}><summary>{t.stages}</summary>
          <ol>{task.assignments.map((step) => <li key={step.id}>
            {t[step.phase]} · {t[step.role]} · {step.model} · {t[step.state]} · {money(step.cost)}
          </li>)}</ol>
          <details open={task.state === 'failed' || undefined}><summary>{t.operation}</summary>
            <ul>{task.operations.map((item) => {
              const stage = task.assignments.find(({ id }) => id === item.assignment)
              const d = item.diagnostics
              return <li key={item.id}>{item.kind} · {t[item.state]} · {money(item.cost)}
                {d && <details open={Boolean(d.error) || undefined}>
                  <summary>{t.diagnostics}{stage && <> · {t[stage.phase]} · {stage.model}</>}</summary>
                  <p>{t.providerState} · {t[d.completion]}{d.reason && <> · {t[d.reason]}</>}</p>
                  <p>{t.tokenLimit} {d.maxOutputTokens}
                    {d.countedInputTokens !== undefined && <> · {t.countedInput} {d.countedInputTokens}</>}
                    {d.inputTokens !== undefined && <> · {t.inputTokens} {d.inputTokens}</>}
                    {d.outputTokens !== undefined && <> · {t.outputTokens} {d.outputTokens}</>}
                    {d.reasoningTokens !== undefined && <> · {t.reasoningTokens} {d.reasoningTokens}</>}</p>
                  {d.error && <p>{t.modelError} · <code>{d.error}</code></p>}
                  {d.requestId && <p>{t.requestId} · <code>{d.requestId}</code></p>}
                </details>}
              </li>
            })}</ul>
          </details>
        </details>
        {task.review && <div><h3>{t.review}</h3>
          <p>{t.unsupported} · {task.review.rejected}</p>
          {task.review.concerns && <p>{task.review.concerns}</p>}
          {task.review.disputed && <p>{t.disputed}</p>}
          {task.review.followup && <p>{t.followup} · {task.review.followup.reason}</p>}
          {task.review.arithmetic && <p>{t.arithmetic} · {t[task.review.arithmetic === 'unsupported' ? 'unsupportedCalc' : task.review.arithmetic]}</p>}
        </div>}
        {task.report && <div><h3>{t.report}</h3><p>{task.report.summary}</p>
          {task.report.insufficient && <p>{t.insufficient}</p>}
          {task.report.needsOwner && <p>{t.decision}</p>}
          {task.report.recommendation && <p>{t.recommendation} · {task.report.recommendation}</p>}
          {task.report.newRole && <p>{t.newRole} · {task.report.newRole}</p>}
          {Boolean(task.report.findings?.length) && <section aria-label={t.findings}><h3>{t.findings}</h3>
            <ul>{task.report.findings?.map(({ heading, detail, refs }, index) => <li key={index}>
              <strong>{heading}</strong> · {detail} {refs.map((ref) => '[' + ref + ']').join(' ')}
            </li>)}</ul>
          </section>}
          {Boolean(task.report.steps?.length) && <section aria-label={t.actionPlan}><h3>{t.actionPlan}</h3>
            <ol>{task.report.steps?.map((step, index) => <li key={index}>{step}</li>)}</ol>
          </section>}
          {Boolean(task.report.risks?.length) && <section aria-label={t.risks}><h3>{t.risks}</h3>
            <ul>{task.report.risks?.map((risk, index) => <li key={index}>{risk}</li>)}</ul>
          </section>}
          <ul>{task.report.claims.map(({ id, quote }) => <li key={id + ':' + quote}>[{id}] {quote}</li>)}</ul>
        </div>}
        {task.evidence.length > 0 && <div><h3>{t.sources}</h3>
          <ul>{task.evidence.map(({ id, source }) => {
            const url = researchLink(source.url)
            return <li key={id}>[{id}] {url ? <a href={url.href} target="_blank" rel="noopener noreferrer">{source.title}</a> : source.title}
              {' · '}{source.publishedAt ?? new Date(source.retrievedAt).toLocaleDateString(locale === 'kk' ? 'kk-KZ' : 'ru-RU')}
              {!source.read && <> · {t.unread}</>}</li>
          })}</ul>
        </div>}
        {task.memories.length > 0 && <div><h3>{t.memories}</h3>
          <ul>{task.memories.map(({ title, text }, index) => <li key={index + ':' + title}>{title} · {text}</li>)}</ul>
        </div>}
      </section>}
    </div>
  </dialog>
}
