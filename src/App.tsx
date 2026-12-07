import { academyIntent } from '../shared/academy'
import { factoryDialogueIntent } from '../shared/factory'
import { AgentTurn } from './ui/AgentTurn'
import { AutonomyPanel } from './ui/AutonomyPanel'
import { RemotePanel } from './ui/RemotePanel'
import { remoteCopy } from './remote-copy'
import { autonomyCopy } from './autonomy-copy'
import type { ScheduleDraft } from '../shared/autonomy'
import { agentCopy } from './agent-copy'
import { FactoryPanel } from './ui/FactoryPanel'
import { AgentPanel } from './ui/AgentPanel'
import { memoryQuestion, parseMemoryCommand, type MemoryPreview } from '../shared/persistent-memory'
import type { ResearchInput, ResearchSource } from '../shared/internet'
import { publicResearchPlan, researchIntent, researchLanguage } from '../shared/research-plan'
import { ApiError } from './api'
import { MemoryPanel } from './ui/MemoryPanel'
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { canContinue, continuationText, MAX_MESSAGE, MOCK_MODEL, type ErrorCode, type Locale, type Turn } from '../shared/protocol'
import { copy, errors, statusText } from './i18n'
import { Scene } from './scene/Scene'
import { useStore } from './store'
import { useChat } from './useChat'
import { Blade } from './ui/Blades'
import { Boot } from './ui/Boot'
import { Hud } from './ui/Hud'
import { SettingsPanel } from './ui/SettingsPanel'
import { ResearchComposer, ResearchSources, ResearchSuggestion } from './ui/InternetPanel'
import { internetCopy } from './internet-copy'
import { voiceLabels } from './voice/labels'
import { VoicePanel, VoiceStatus } from './voice/VoicePanel'
import { useVoice } from './voice/useVoice'
import { budgetMessage } from './voice/budget'
import { voiceCommand } from './voice/commands'
import { runHandsFree } from './voice/handsFree'
import type { Transcribed } from '../shared/voice'

const ReplyMarkdown = lazy(() => import('./ui/ReplyMarkdown'))
const historyDate = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' })

function TurnPair({ turn, locale, onSpeak, onRemember, agent }: { turn: Turn; locale: Locale; onSpeak?: () => void; onRemember?: (source: ResearchSource) => void; agent?: ReactNode }) {
  const t = copy[locale]
  return (
    <div className="mansur-turn">
      <div className="mansur-message mansur-user"><span>{t.user}</span><p>{turn.input}</p>
        {turn.originalTranscript && turn.originalTranscript !== turn.input && <details>
          <summary>{voiceLabels[locale].originalTranscript}</summary><p>{turn.originalTranscript}</p>
        </details>}
      </div>
      <div className="mansur-message">
        <span>{t.assistant}</span>
        {turn.output && (turn.status === 'running' ? <p>{turn.output}</p> : (
          <Suspense fallback={<p>{turn.output}</p>}><ReplyMarkdown text={turn.output} /></Suspense>
        ))}
        {Boolean(turn.researchSources?.length) && <ResearchSources locale={locale} sources={turn.researchSources ?? []} remember={onRemember} />}
        {turn.status === 'completed' && turn.output && onSpeak && <button className="bl-btn mansur-read-answer"
          type="button" onClick={onSpeak}>{voiceLabels[locale].speak}</button>}
        {agent}
        {turn.status !== 'completed' && !turn.agentTaskId && (
          <div className="mansur-turn-state">
            {turn.error ? errors[locale][turn.error] : statusText[locale][turn.status]}
          </div>
        )}
      </div>
    </div>
  )
}

const AccountabilityPanel = lazy(() => import('./ui/AccountabilityPanel').then(({ AccountabilityPanel }) => ({ default: AccountabilityPanel })))
const AcademyPanel = lazy(() => import('./ui/AcademyPanel').then(({ AcademyPanel }) => ({ default: AcademyPanel })))

export default function App() {
  const [locale, setLocale] = useState<Locale>(() => localStorage.getItem('mansur.locale') === 'kk' ? 'kk' : 'ru')
  const [password, setPassword] = useState('')
  const [draft, setDraft] = useState('')
  const [memoryStoryConversation, setMemoryStoryConversation] = useState<string>()
  const [deleting, setDeleting] = useState(false)
  const [accountabilityOpen,setAccountabilityOpen] = useState(false)
  const [academyOpen, setAcademyOpen] = useState(false)
  const [factoryOpen, setFactoryOpen] = useState(false)
  const [agentOpen, setAgentOpen] = useState(false)
  const [tasksOpen, setTasksOpen] = useState<{ draft?: ScheduleDraft }>()
  const [selectedAgent, setSelectedAgent] = useState<string>()
  const [directGoal, setDirectGoal] = useState<string>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [remoteOpen, setRemoteOpen] = useState(false)
  const [mobileHistory, setMobileHistory] = useState(false)
  const [memoryPanel, setMemoryPanel] = useState<{ preview?: MemoryPreview; batchId?: string } | null>(null)
  const [memoryError, setMemoryError] = useState<ErrorCode>()
  const [memoryPending, setMemoryPending] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [voiceDraft, setVoiceDraft] = useState<{ session: string; language?: Locale; originalTranscript: string } | null>(null)
  const [cloudConsent, setCloudConsent] = useState(false)
  const [handsFree, setHandsFree] = useState(false)
  const [paused, setPaused] = useState(false)
  const pausedRef = useRef(false)
  const [micLocked, setMicLocked] = useState(() => localStorage.getItem('mansur.micLocked') === 'true')
  const [pageVisible, setPageVisible] = useState(() => !document.hidden)
  const [commandNotice, setCommandNotice] = useState('')
  const session = useRef<AbortController | null>(null)
  const area = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const phase = useStore((s) => s.phase)
  const chat = useChat(locale)
  const t = copy[locale]
  const r = remoteCopy[locale]
  const remote = window.location.protocol === 'https:'
  const id = chat.detail?.conversation.id
  const hasActiveAgent = chat.detail?.turns.some((turn) => turn.agentTaskId && turn.status === 'running')
  const refreshAgentTurns = chat.refreshAgentTurns
  useEffect(() => {
    if (!id || !hasActiveAgent) return
    let pending = false
    const check = async () => {
      if (pending) return
      pending = true
      try { await refreshAgentTurns(id) } finally { pending = false }
    }
    const timer = setInterval(() => { void check() }, 1000)
    return () => clearInterval(timer)
  }, [id, hasActiveAgent, refreshAgentTurns])
  const voice = useVoice(chat.voice, locale, id, chat.newReply, (result) => {
    setDraft(result.text.slice(0, MAX_MESSAGE))
    setVoiceDraft({ session: result.session, originalTranscript: result.text, language: result.languages.length === 1 ? result.languages[0] : undefined })
    setCloudConsent(false)
  })
  const v = voiceLabels[locale]
  const recording = voice.phase === 'listening'
  const capturing = ['requesting', 'settling', 'listening', 'recognizing'].includes(voice.phase)
  const soundActive = voice.phase === 'preparing' || voice.phase === 'playing'

  function clearVoiceDraft() {
    if (voiceDraft) setDraft('')
    setVoiceDraft(null)
  }
  const model = chat.detail?.conversation.model ?? MOCK_MODEL
  const cloud = model !== MOCK_MODEL
  const provider = chat.settings ? (cloud ? chat.settings.cloud : 'local') : null
  const consentMode = chat.settings?.cloudConsentMode ?? 'per-message'
  const dialogueConsent = chat.detail?.conversation.cloudTextAllowed === true
  const cloudAuthorized = consentMode === 'always' || (consentMode === 'per-conversation' && dialogueConsent)
    || (consentMode === 'per-message' && cloudConsent)
  const localFactory = Boolean(factoryDialogueIntent(draft) || academyIntent(draft))
  const canSend = !cloud || (cloudAuthorized && chat.settings?.cloud !== 'disabled')
  const active = chat.active?.conversationId === id ? chat.active : null
  const latest = chat.detail?.turns.at(-1)
  const continuation = cloud && canContinue(latest) ? latest : undefined
  // Per-message cloud approval must remain manual. Never auto-check consent.
  const handsFreeAllowed = Boolean(id && voice.canRecord && voice.canSpeak && voice.report?.settings.autoplay &&
    !chat.busy && !capturing && !soundActive && !draft.trim() && !voiceDraft && !deleting && pageVisible && !micLocked &&
    (!cloud || (canSend && consentMode !== 'per-message')))

  function pauseDialogue(value: boolean) {
    pausedRef.current = value
    setPaused(value)
  }

  function togglePause() {
    const next = !pausedRef.current
    pauseDialogue(next)
    if (next) voice.interrupt()
    setCommandNotice(next ? '' : v.commandResumed)
  }

  function lockMic(value: boolean) {
    localStorage.setItem('mansur.micLocked', String(value))
    setMicLocked(value)
    if (!value) {
      setCommandNotice('')
      return
    }
    if (session.current) stopHandsFree()
    else voice.stop()
    setCommandNotice('')
  }

  function stopHandsFree(controller = session.current) {
    if (!controller || session.current !== controller) return
    controller.abort()
    session.current = null
    setHandsFree(false)
    pauseDialogue(false)
    voice.stop()
    voice.resetControls()
    void chat.stop()
  }

  async function startHandsFree() {
    if (!handsFreeAllowed || session.current || document.hidden) return
    const controller = new AbortController()
    session.current = controller
    setHandsFree(true)
    pauseDialogue(false)
    setCommandNotice('')
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopHandsFree(controller)
    }, { signal: controller.signal })
    window.addEventListener('pagehide', () => stopHandsFree(controller), { signal: controller.signal })
    try {
      await runHandsFree<Transcribed, { playing: Promise<boolean> }>(controller.signal, {
        capture: (afterPlayback) => document.hidden ? Promise.resolve(null) : voice.start(true, afterPlayback),
        command: async (result) => {
          const command = voiceCommand(result.text, pausedRef.current)
          if (!command) return pausedRef.current
          if (command === 'clarify') {
            setCommandNotice(v.commandClarify)
            return true
          }
          if (command === 'stop') {
            stopHandsFree(controller)
            setCommandNotice(v.commandStopped)
          } else if (command === 'mic-off') {
            lockMic(true)
          } else if (command === 'pause' || command === 'resume') {
            const next = command === 'pause'
            pauseDialogue(next)
            setCommandNotice(next ? '' : v.commandResumed)
          } else if (command === 'stop-speech') {
            setCommandNotice(voice.interrupt() ? v.commandSpeechStopped : v.commandNoSpeech)
          } else if (command === 'replay') {
            const played = await voice.replay()
            if (!controller.signal.aborted) setCommandNotice(played ? v.commandReplayed : v.commandNoAudio)
            return played ? 'played' : true
          } else {
            const { volume, speed } = voice.adjust(command)
            setCommandNotice(`${v.volume} ${Math.round(volume * 100)}% · ${v.speed} ${speed}×`)
          }
          return true
        },
        send: async (result) => {
          const text = result.text.trim().slice(0, MAX_MESSAGE)
          if (!text || controller.signal.aborted || document.hidden) return null
          const reply: { playing?: Promise<boolean> } = {}
          follow.current = true
          setCommandNotice('')
          voice.beginModelTiming()
          const ok = await chat.send(text, false, {
            voiceSession: result.session, originalTranscript: result.text, handsFree: true, voiceTiming: voice.previousTiming(), onTiming: voice.modelTiming, language: result.languages.length === 1 ? result.languages[0] : undefined,
            onCompleted: (target, canSpeak) => {
              // The server emits completion after the reply and charge are committed.
              // Start TTS while the UI refreshes history and usage.
              if (!controller.signal.aborted && !document.hidden) {
                reply.playing = pausedRef.current || !canSpeak ? Promise.resolve(true) : voice.speak(target, true, true)
              }
            },
          })
          return ok && reply.playing ? { playing: reply.playing } : null
        },
        play: ({ playing }) => playing,
      })
    } catch {
      // Unexpected client failures also end the session; never retry a cloud turn.
      stopHandsFree(controller)
    } finally {
      controller.abort()
      if (session.current === controller) {
        session.current = null
        setHandsFree(false)
        pauseDialogue(false)
        voice.resetControls()
      }
    }
  }

  useEffect(() => {
    const update = () => setPageVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  useEffect(() => {
    document.documentElement.lang = locale
    localStorage.setItem('mansur.locale', locale)
  }, [locale])

  useEffect(() => {
    follow.current = true
  }, [id])

  useEffect(() => {
    if (area.current && follow.current) area.current.scrollTop = area.current.scrollHeight
  }, [id, chat.detail?.turns, active])

  function createDialogue() {
    if (session.current || chat.busy) return
    if (cloud) {
      setSettingsOpen(true)
      return
    }
    setDeleting(false)
    setCloudConsent(false)
    voice.reset()
    clearVoiceDraft()
    void chat.create(model)
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!remote && !password) return
    clearVoiceDraft()
    voice.reset()
    void chat.authenticate(password)
    setPassword('')
  }

  async function previewMemory(text: string) {
    if (!chat.memory || memoryPending) return
    setMemoryPending(true)
    setMemoryError(undefined)
    try {
      const preview = await chat.memory.preview(text, id)
      setMemoryPanel({ preview })
      setDraft((current) => current.trim() === text ? '' : current)
      setVoiceDraft(null)
      setCloudConsent(false)
    } catch (reason) {
      setMemoryError(reason instanceof ApiError ? reason.code : 'connection_lost')
    } finally {
      setMemoryPending(false)
    }
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || chat.busy || memoryPending || capturing || session.current) return
    if (parseMemoryCommand(text) && !memoryQuestion(text)) {
      void previewMemory(text)
      return
    }
    if (!canSend && !memoryQuestion(text) && !localFactory) return
    follow.current = true
    setDraft('')
    setCloudConsent(false)
    void chat.send(text, cloud && consentMode === 'per-message' && cloudConsent,
      { voiceSession: voiceDraft?.session, language: voiceDraft?.language, originalTranscript: voiceDraft?.originalTranscript,
        direct: directGoal === text ? true : undefined,
        memoryReview: id && memoryStoryConversation === id && !voiceDraft ? true : undefined }).then((ok) => {
      if (ok) {
        setVoiceDraft(null)
        setMemoryStoryConversation(undefined)
        setDirectGoal(undefined)
      }
      else setDraft((current) => current || text)
    })
  }

  function continueReply() {
    if (!continuation || chat.busy || !canSend || session.current) return
    follow.current = true
    setCloudConsent(false)
    void chat.send(continuationText[locale], cloud && consentMode === 'per-message' && cloudConsent, { continuedFrom: continuation.id })
  }

  function sendResearch(research: ResearchInput) {
    if (!canSend || chat.busy || handsFree || capturing || session.current) return
    const text = draft.trim() || research.target
    follow.current = true
    setDraft('')
    setCloudConsent(false)
    setMemoryStoryConversation(undefined)
    void chat.send(text, cloud && consentMode === 'per-message' && cloudConsent, { research,
      voiceSession: voiceDraft?.session, language: voiceDraft?.language, originalTranscript: voiceDraft?.originalTranscript }).then((ok) => {
      if (ok) setVoiceDraft(null)
      else setDraft((current) => current || text)
    })
  }

  const internetMode = chat.settings?.internet?.mode ?? 'off'
  const draftLanguage = voiceDraft?.language ?? researchLanguage(draft, locale)
  const researchCandidate = internetMode !== 'off' && !handsFree && !parseMemoryCommand(draft) && !memoryQuestion(draft) && researchIntent(draft)
  const suggestedQuery = researchCandidate ? publicResearchPlan(draft, draftLanguage)?.queries[0]?.target : undefined

  return (
    <>
      <Scene />
      <Hud locale={locale} onLocale={(next) => { stopHandsFree(); setLocale(next) }} provider={provider}
        onVoiceSettings={!remote && voice.report && phase !== 'boot' ? () => { if (!session.current) voice.reset(); setVoiceOpen(true) } : undefined}
        onSettings={chat.settings && phase !== 'boot' ? () => {
          stopHandsFree()
          if (chat.researchStage) { setSettingsOpen(true); return }
          void chat.refreshSettings().then((loaded) => { if (loaded) setSettingsOpen(true) })
        } : undefined}>
        {phase === 'offline' && (
          <form className="bl bl-front mansur-login" onSubmit={signIn}>
            <header className="bl-head"><h2 className="bl-title">{t.loginTitle}</h2></header>
            <div className="mansur-login-body">
              <p>{remote ? r.remoteLogin : t.loginHint}</p>
              <label htmlFor="local-password">{remote ? r.ticket : t.password}</label>
              <input id="local-password" type="password" autoComplete="off" autoFocus value={password}
                maxLength={256} required={!remote} disabled={chat.busy} onChange={(event) => setPassword(event.target.value)} />
              {memoryError && <p className="mansur-error" role="alert">{errors[locale][memoryError]}</p>}
              {chat.error && <p className="mansur-error" role="alert">{chat.error === 'budget_limit' ? budgetMessage(locale, chat.budget) : errors[locale][chat.error] ?? errors[locale].server_error}</p>}
              <button className="mansur-primary" disabled={chat.busy || !remote && !password} type="submit">
                {chat.busy ? t.authenticating : t.login}
              </button>
            </div>
          </form>
        )}
        {chat.settings && phase !== 'boot' && phase !== 'offline' && (
          <main className={`mansur-workspace${mobileHistory ? ' mansur-show-history' : ''}`}>
            <Blade area="history" title={t.history} actions={
              <button className="bl-btn" disabled={chat.busy || handsFree} onClick={createDialogue}>{t.newChat}</button>
            }>
              <nav className="bl-body mansur-history-body" aria-label={t.history}>
                {chat.history.conversations.length === 0 && <p className="mansur-empty">{t.emptyHistory}</p>}
                {chat.history.conversations.map((entry) => (
                  <button className="mansur-thread" type="button" key={entry.id} disabled={chat.busy || handsFree}
                    aria-current={entry.id === id ? 'true' : undefined} onClick={() => {
                      setMobileHistory(false)
                      setDeleting(false)
                      setCloudConsent(false)
                      if (entry.id === id) return
                      voice.reset()
                      clearVoiceDraft()
                      if (cloud || entry.model !== MOCK_MODEL) setDraft('')
                      void chat.open(entry.id)
                    }}>
                    <span>{entry.title || t.untitled}
                      {entry.model !== MOCK_MODEL && <small className="mansur-model-tag">OpenAI</small>}
                    </span>
                    <time dateTime={new Date(entry.updatedAt).toISOString()}>
                      {historyDate.format(entry.updatedAt)}
                    </time>
                  </button>
                ))}
                {chat.history.hasOlder && <button className="bl-btn mansur-more" disabled={chat.busy || handsFree}
                  onClick={() => void chat.olderConversations()}>{t.more}</button>}
              </nav>
            </Blade>
            <Blade area="chat" title={t.dialog} actions={<>
              <button type="button" className="bl-btn mansur-mobile-history" aria-expanded={mobileHistory}
                onClick={() => setMobileHistory((shown) => !shown)}>{t.history}</button>
              {chat.autonomy && <button type="button" className="bl-btn" onClick={() => { stopHandsFree(); setTasksOpen({}) }}>{autonomyCopy[locale].title}</button>}
              {chat.agents && <button className="bl-btn" onClick={() => { stopHandsFree(); setSelectedAgent(undefined); setAgentOpen(true) }}>{agentCopy[locale].title}</button>}
              {id && !remote && <button className="bl-btn" disabled={chat.busy || handsFree} onClick={() => setDeleting(true)}>{t.deleteChat}</button>}
            </>}>
              {deleting && id && (
                <div className="mansur-delete" role="alertdialog" aria-label={t.deletePrompt}>
                  <p>{t.deletePrompt}</p>
                  <button type="button" className="bl-btn" onClick={() => setDeleting(false)}>{t.cancelDelete}</button>
                  <button type="button" className="bl-btn" onClick={() => {
                    setDeleting(false)
                    voice.reset()
                    clearVoiceDraft()
                    void chat.remove(id)
                  }}>{t.confirmDelete}</button>
                </div>
              )}
              <div className="bl-body mansur-transcript" ref={area} role="log" aria-label={t.dialog}
                onScroll={() => {
                  const el = area.current
                  if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
                }}>
                {chat.detail?.hasOlder && <button className="bl-btn mansur-more" disabled={chat.busy || handsFree}
                  onClick={() => { follow.current = false; void chat.olderTurns() }}>{t.more}</button>}
                {(!chat.detail?.turns.length && !active) && <p className="mansur-empty">{t.emptyDialog}</p>}
                {chat.detail?.turns.map((turn) => <TurnPair key={turn.id} turn={turn} locale={locale}
                  onRemember={chat.memory && !chat.busy && !handsFree ? (source) => setMemoryPanel({ preview: {
                    command: 'remember', title: source.title.slice(0, 100), source: { kind: 'research', url: source.url,
                      retrievedAt: source.retrievedAt, conversationId: turn.conversationId, turnId: turn.id },
                  } }) : undefined}
                  agent={(turn.agentProposal || turn.agentTaskId) && chat.agents && chat.settings ? <AgentTurn turn={turn}
                    locale={locale} settings={chat.settings} client={chat.agents} cloudDialogue={cloud} disabled={chat.busy || Boolean(hasActiveAgent) || handsFree}
                    onChange={() => void refreshAgentTurns(turn.conversationId)}
                    details={(task) => { stopHandsFree(); setSelectedAgent(task); setAgentOpen(true) }}
                    onDirect={(goal) => { setDraft(goal); setDirectGoal(goal); setCloudConsent(false) }} /> : turn.scheduleDraft && chat.autonomy ?
                    <button type="button" className="bl-btn" disabled={chat.busy || handsFree}
                      onClick={() => setTasksOpen({ draft: turn.scheduleDraft })}>{autonomyCopy[locale].draft}</button> : undefined}
                  onSpeak={(!turn.memoryIsolated || Boolean(turn.agentTaskId)) && !handsFree && voice.canSpeak && !capturing && voice.phase !== 'preparing'
                    ? () => void voice.speak({ conversation: turn.conversationId, turn: turn.id }) : undefined} />)}
                {active && <TurnPair turn={active} locale={locale} />}
              </div>
              {chat.researchStage && <small className="mansur-turn-state" role="status">{internetCopy[locale][chat.researchStage]}</small>}
              {chat.error && <p className="mansur-error" role="alert">{chat.error === 'budget_limit' ? budgetMessage(locale, chat.budget) : errors[locale][chat.error] ?? errors[locale].server_error}</p>}
              {chat.memoryActivity && <div className="mansur-voice-controls" role="status">
                {chat.memoryActivity.saved > 0 && <span>{locale === 'ru' ? 'Сохранено в память' : 'Жадқа сақталды'} · {chat.memoryActivity.saved}</span>}
                {chat.memoryActivity.proposed > 0 && <button className="bl-btn" type="button" disabled={handsFree || capturing}
                  onClick={() => { setMemoryPanel({ batchId: chat.memoryActivity?.batchId }); chat.clearMemoryActivity() }}>
                  {locale === 'ru' ? 'Проверить предложения памяти' : 'Жад ұсыныстарын тексеру'} · {chat.memoryActivity.proposed}
                </button>}
              </div>}
              <form className="mansur-compose" onSubmit={send}>
                <label htmlFor="message">{t.message}</label>
                <textarea id="message" rows={2} value={draft} maxLength={MAX_MESSAGE}
                  disabled={deleting || capturing || handsFree || memoryPending} onChange={(event) => {
                    setMemoryError(undefined)
                    setDraft(event.target.value)
                    setCloudConsent(false)
                  }} />
                {voice.report?.settings.enabled && <div className="mansur-voice-controls">
                  <VoiceStatus locale={locale} voice={voice} micLocked={micLocked} paused={paused} />
                  {commandNotice && <output className="mansur-voice-notice">{commandNotice}</output>}
                  <button className="bl-btn" type="button" disabled={!handsFree && !handsFreeAllowed}
                    title={handsFree ? v.handsFreeActive : v.handsFreeHint}
                    onClick={() => handsFree ? stopHandsFree() : void startHandsFree()}>{handsFree ? v.handsFreeStop : v.handsFreeStart}</button>
                  {handsFree && soundActive && <button className="bl-btn" type="button"
                    onClick={voice.interrupt}>{v.interrupt}</button>}
                  {!handsFree && !capturing && <button className="bl-btn" type="button" disabled={!voice.canRecord || micLocked || soundActive || deleting || chat.busy}
                    title={v.limit} onClick={() => void voice.start()}><svg viewBox="0 0 24 24" width="16" height="16" focusable="false"
                      aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
                      <rect x="9" y="3" width="6" height="12" rx="3" />
                      <path d="M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6" />
                    </svg>{v.record}</button>}
                  {!handsFree && recording && <button className="bl-btn" type="button" onClick={voice.stopRecording}>{v.finish}</button>}
                  {!handsFree && capturing && <button className="bl-btn" type="button" onClick={voice.stop}>{v.cancel}</button>}
                  {!handsFree && soundActive && <button className="bl-btn" type="button" onClick={voice.stop}>{v.stop}</button>}
                  {!id && <p>{v.create}</p>}
                </div>}
                {voiceDraft && <div className="mansur-voice-controls">
                  <p>{v.draft}</p>
                  <button className="bl-btn" type="button" disabled={chat.busy} onClick={clearVoiceDraft}>{v.discard}</button>
                </div>}
                {cloud && !localFactory && <p className="mansur-cloud-notice">{t.cloudTextNotice}</p>}
                {cloud && !localFactory && consentMode === 'per-message' && <label className="mansur-consent">
                  <input type="checkbox" checked={cloudConsent} disabled={chat.busy || chat.settings.cloud === 'disabled'}
                    onChange={(event) => setCloudConsent(event.target.checked)} />
                  {t.sendConsent}
                </label>}
                {cloud && consentMode === 'per-conversation' && !dialogueConsent && id && (
                  <button type="button" className="bl-btn mansur-dialogue-consent"
                    disabled={chat.busy || chat.settings.cloud === 'disabled'}
                    onClick={() => void chat.setConversationConsent(id, true)}>{t.allowDialogueConsent}</button>
                )}
                {researchCandidate && (internetMode === 'confirm' || !suggestedQuery) && <ResearchSuggestion key={draft}
                  locale={locale} suggested={suggestedQuery} disabled={!canSend || chat.busy || capturing || deleting}
                  send={(target) => sendResearch({ kind: 'search', target, language: draftLanguage, confirmed: true })} />}
                {internetMode !== 'off' && !handsFree && <ResearchComposer key={id ?? 'new'} locale={locale} mode={internetMode}
                  disabled={!canSend || chat.busy || capturing || deleting} send={sendResearch} />}
                {active ? <button type="button" className="mansur-primary" disabled={handsFree || chat.stopping || active.status !== 'running'}
                  onClick={() => void chat.stop()}>{chat.stopping ? t.stopping : t.stop}</button>
                  : <button type="submit" className="mansur-primary" disabled={handsFree || chat.busy || deleting || capturing || memoryPending || !draft.trim() || (!canSend && !parseMemoryCommand(draft) && !memoryQuestion(draft) && !localFactory)}>{t.send}</button>}
                {continuation && !active && <button type="button" className="bl-btn mansur-continue"
                  disabled={handsFree || chat.busy || deleting || !canSend} onClick={continueReply}>{continuationText[locale]}</button>}
              </form>
            </Blade>
          </main>
        )}
      </Hud>
      {phase === 'boot' && <Boot locale={locale} />}
      {remoteOpen && chat.remote && !remote && <RemotePanel client={chat.remote} locale={locale} conversation={id} onClose={() => setRemoteOpen(false)} />}
      {voiceOpen && voice.report && <VoicePanel locale={locale} voice={voice} micLocked={micLocked} handsFree={handsFree} paused={paused}
        onToggleMic={() => lockMic(!micLocked)} onTogglePause={togglePause} onBeforeSave={() => stopHandsFree()}
        close={() => setVoiceOpen(false)} />}
      {memoryPanel && chat.memory && <MemoryPanel locale={locale} client={chat.memory} conversation={id} preview={memoryPanel.preview} batchId={memoryPanel.batchId}
        onStoryDraft={id && cloud && chat.settings?.cloud !== 'disabled' && !draft.trim() && !chat.busy ? (story) => {
          setMemoryStoryConversation(id)
          setVoiceDraft(null)
          setDraft(story)
          setCloudConsent(false)
          setMemoryPanel(null)
        } : undefined}
        close={() => setMemoryPanel(null)} openDialogue={(target) => {
          voice.reset()
          setVoiceDraft(null)
          setDraft('')
          setCloudConsent(false)
          setMemoryPanel(null)
          void chat.open(target)
        }} />}
      {tasksOpen && chat.autonomy && chat.settings && <AutonomyPanel locale={locale} client={chat.autonomy} conversation={id}
        draft={tasksOpen.draft} limit={remote ? 0 : chat.settings.billing.limits.requestCents} remote={remote} onUpdate={() => { if (id) void refreshAgentTurns(id) }}
        onClose={() => { setTasksOpen(undefined); if (id) void refreshAgentTurns(id) }} />}
      {agentOpen && chat.agents && chat.settings && <AgentPanel locale={locale} client={chat.agents} conversation={id} academy={!remote ? chat.academy : undefined}
        remote={chat.settings.remoteFlags}
        onAccountability={!remote && chat.accountability ? () => { setAgentOpen(false); setAccountabilityOpen(true) } : undefined} onAcademy={!remote && chat.academy ? () => { setAgentOpen(false); setAcademyOpen(true) } : undefined} onFactory={chat.factory ? () => { setAgentOpen(false); setFactoryOpen(true) } : undefined}
        initialGoal={draft} cloudDialogue={cloud} internet={chat.settings.internet?.mode !== undefined && chat.settings.internet.mode !== 'off'}
        canUseMemory={chat.detail?.conversation.memoryEnabled === true && (!chat.settings.remoteFlags || chat.settings.remoteFlags.memory)} limitCents={chat.settings.billing.limits.requestCents}
        preferences={chat.settings.agentPreferences} initialTask={selectedAgent}
        onStarted={() => { if (id) void refreshAgentTurns(id) }}
        onClose={() => { setAgentOpen(false); if (id) void refreshAgentTurns(id); void chat.refreshSettings() }} />}
      {accountabilityOpen && !remote && chat.accountability && <Suspense fallback={null}>
        <AccountabilityPanel locale={locale} client={chat.accountability} onClose={()=>setAccountabilityOpen(false)}/>
      </Suspense>}
      {academyOpen && !remote && chat.academy && <Suspense fallback={null}><AcademyPanel client={chat.academy} locale={locale}
        onClose={() => { setAcademyOpen(false); void chat.refreshSettings() }} /></Suspense>}
      {factoryOpen && chat.factory && <FactoryPanel locale={locale} client={chat.factory} remote={remote}
        onClose={() => { setFactoryOpen(false); void chat.refreshSettings() }} />}
      {settingsOpen && chat.settings && <SettingsPanel locale={locale} model={model} settings={chat.settings}
        onRemote={chat.remote && !remote ? () => { setSettingsOpen(false); setRemoteOpen(true) } : undefined}
        onDisconnect={remote ? () => { stopHandsFree(); void chat.disconnect() } : undefined}
        backup={chat.backup} onBackupChange={() => { void chat.refreshSettings() }}
        onInternet={chat.saveInternet}
        busy={chat.busy} error={chat.error} onClose={() => setSettingsOpen(false)}
        onMemory={chat.memory ? () => { setSettingsOpen(false); setMemoryPanel({}) } : undefined}
        onCreate={async (nextModel, consent) => {
          const created = await chat.create(nextModel, consent)
          if (created) {
            voice.reset()
            setVoiceDraft(null)
            setDeleting(false)
            setDraft('')
            setCloudConsent(false)
            setSettingsOpen(false)
          }
        }}
        dialogueConsent={dialogueConsent}
        onConsentMode={async (mode, confirmed) => {
          const saved = await chat.saveConsentMode(mode, confirmed)
          if (saved) setCloudConsent(false)
          return saved
        }}
        onDialogueConsent={id && cloud ? (allowed) => chat.setConversationConsent(id, allowed) : undefined}
        onReplyProfile={chat.saveReplyProfile} onLimits={chat.saveLimits} onReconcile={chat.reconcile} />}
    </>
  )
}
