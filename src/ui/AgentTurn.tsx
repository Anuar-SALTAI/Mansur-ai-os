import { useState } from 'react'
import { defaultAgentPreferences } from '../../shared/agents'
import { publicResearchPlan, researchLanguage } from '../../shared/research-plan'
import { MOCK_MODEL, type ErrorCode, type Locale, type Settings, type Turn } from '../../shared/protocol'
import { agentCopy } from '../agent-copy'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'

type Client = ReturnType<typeof conversationApi>['agents']

export function AgentTurn({ turn, locale, settings, client, disabled, cloudDialogue, onChange, details, onDirect }: {
  turn: Turn; locale: Locale; settings: Settings; client: Client; disabled: boolean; cloudDialogue: boolean;
  onChange: () => void; details: (id: string) => void; onDirect: (goal: string) => void
}) {
  const t = agentCopy[locale]
  const [cloud, setCloud] = useState(false)
  const [web, setWeb] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<ErrorCode>()
  const prefs = settings.agentPreferences ?? defaultAgentPreferences
  const usesCloud = Object.values(prefs.models).some((model) => model !== MOCK_MODEL)
  const query = settings.internet?.mode && settings.internet.mode !== 'off' ?
    publicResearchPlan(turn.input, researchLanguage(turn.input, locale))?.queries[0]?.target : undefined
  async function act(work: () => Promise<unknown>) {
    setPending(true)
    setError(undefined)
    try { await work(); onChange() }
    catch (problem) { setError(problem instanceof ApiError ? problem.code : 'connection_lost') }
    finally { setPending(false) }
  }
  const money = new Intl.NumberFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', { maximumFractionDigits: 9 })
  const progress = turn.agentProgress
  return <div className="mansur-agent-turn">
    {error && <p role="alert">{errors[locale][error]}</p>}
    {turn.agentProposal && <>
      <p>{t.proposal}</p>
      {query && <label><input type="checkbox" checked={web} onChange={(e) => setWeb(e.target.checked)} /> {t.publicQuery} · {query}</label>}
      {usesCloud && cloudDialogue && <label><input type="checkbox" checked={cloud} onChange={(e) => setCloud(e.target.checked)} /> {t.cloud}</label>}
      {usesCloud && !cloudDialogue && <p>{t.cloudDialogueNeeded}</p>}
      <div className="mansur-voice-controls">
        <button type="button" className="bl-btn" disabled={disabled || pending || (usesCloud && (!cloud || !cloudDialogue))}
          onClick={() => void act(() => client.accept({ id: turn.id, conversation: turn.conversationId, locale, cloud, web }))}>{t.start}</button>
        <button type="button" className="bl-btn" disabled={disabled || pending} onClick={() => onDirect(turn.input)}>{t.direct}</button>
      </div>
    </>}
    {turn.agentTaskId && <>
      <p>{t[turn.status]}{progress?.role && <> · {t[progress.role]}</>}{progress?.phase && <> · {t[progress.phase]}</>}</p>
      {progress && <p>{t.costs} {money.format(progress.cost.spent / 1e9)} USD · {t.held} {money.format(progress.cost.held / 1e9)} USD</p>}
      {progress?.error && <p role="alert">{errors[locale][progress.error]}</p>}
      <div className="mansur-voice-controls">
        <button type="button" className="bl-btn" onClick={() => turn.agentTaskId && details(turn.agentTaskId)}>{t.details}</button>
        {turn.status === 'running' && <button type="button" className="bl-btn" disabled={pending}
          onClick={() => void act(() => client.control({ action: 'cancel', id: turn.id }))}>{t.cancel}</button>}
      </div>
    </>}
  </div>
}
