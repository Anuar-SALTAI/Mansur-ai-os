import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react'
import { canContinue, continuationText, MAX_MESSAGE, MOCK_MODEL, type Locale, type Turn } from '../shared/protocol'
import { copy, errors, statusText } from './i18n'
import { Scene } from './scene/Scene'
import { useStore } from './store'
import { useChat } from './useChat'
import { Blade } from './ui/Blades'
import { Boot } from './ui/Boot'
import { Hud } from './ui/Hud'
import { VoiceControls } from './ui/VoiceControls'
import { SettingsPanel } from './ui/SettingsPanel'

const ReplyMarkdown = lazy(() => import('./ui/ReplyMarkdown'))
const historyDate = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' })

function TurnPair({ turn, locale }: { turn: Turn; locale: Locale }) {
  const t = copy[locale]
  return (
    <div className="mansur-turn">
      <div className="mansur-message mansur-user"><span>{t.user}</span><p>{turn.input}</p></div>
      <div className="mansur-message">
        <span>{t.assistant}</span>
        {turn.output && (turn.status === 'running' ? <p>{turn.output}</p> : (
          <Suspense fallback={<p>{turn.output}</p>}><ReplyMarkdown text={turn.output} /></Suspense>
        ))}
        {turn.status !== 'completed' && (
          <div className="mansur-turn-state">
            {turn.error ? errors[locale][turn.error] : statusText[locale][turn.status]}
          </div>
        )}
      </div>
    </div>
  )
}

export default function App() {
  const [locale, setLocale] = useState<Locale>(() => localStorage.getItem('mansur.locale') === 'kk' ? 'kk' : 'ru')
  const [password, setPassword] = useState('')
  const [draft, setDraft] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [cloudConsent, setCloudConsent] = useState(false)
  const area = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const phase = useStore((s) => s.phase)
  const chat = useChat(locale)
  const t = copy[locale]
  const id = chat.detail?.conversation.id
  const model = chat.detail?.conversation.model ?? MOCK_MODEL
  const cloud = model !== MOCK_MODEL
  const provider = chat.settings ? (cloud ? chat.settings.cloud : 'local') : null
  const consentMode = chat.settings?.cloudConsentMode ?? 'per-message'
  const dialogueConsent = chat.detail?.conversation.cloudTextAllowed === true
  const cloudAuthorized = consentMode === 'always' || (consentMode === 'per-conversation' && dialogueConsent)
    || (consentMode === 'per-message' && cloudConsent)
  const canSend = !cloud || (cloudAuthorized && chat.settings?.cloud !== 'disabled')
  const active = chat.active?.conversationId === id ? chat.active : null
  const latest = chat.detail?.turns.at(-1)
  const continuation = cloud && canContinue(latest) ? latest : undefined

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

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!password) return
    void chat.authenticate(password)
    setPassword('')
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || chat.busy || !canSend) return
    follow.current = true
    setDraft('')
    setCloudConsent(false)
    void chat.send(text, cloud && consentMode === 'per-message' && cloudConsent).then((ok) => {
      if (!ok) setDraft((current) => current || text)
    })
  }

  function continueReply() {
    if (!continuation || chat.busy || !canSend) return
    follow.current = true
    setCloudConsent(false)
    void chat.send(continuationText[locale], cloud && consentMode === 'per-message' && cloudConsent, continuation.id)
  }

  return (
    <>
      <Scene />
      <Hud locale={locale} onLocale={setLocale} provider={provider}
        onSettings={chat.settings && phase !== 'boot' ? () => {
          void chat.refreshSettings().then((loaded) => { if (loaded) setSettingsOpen(true) })
        } : undefined}>
        {phase === 'offline' && (
          <form className="bl bl-front mansur-login" onSubmit={signIn}>
            <header className="bl-head"><h2 className="bl-title">{t.loginTitle}</h2></header>
            <div className="mansur-login-body">
              <p>{t.loginHint}</p>
              <label htmlFor="local-password">{t.password}</label>
              <input id="local-password" type="password" autoComplete="off" autoFocus value={password}
                maxLength={256} required disabled={chat.busy} onChange={(event) => setPassword(event.target.value)} />
              {chat.error && <p className="mansur-error" role="alert">{errors[locale][chat.error] ?? errors[locale].server_error}</p>}
              <button className="mansur-primary" disabled={chat.busy || !password} type="submit">
                {chat.busy ? t.authenticating : t.login}
              </button>
            </div>
          </form>
        )}
        {chat.settings && phase !== 'boot' && phase !== 'offline' && (
          <main className="mansur-workspace">
            <Blade area="history" title={t.history} actions={
              <button className="bl-btn" disabled={chat.busy} onClick={() => {
                setDeleting(false)
                setCloudConsent(false)
                if (cloud) setDraft('')
                void chat.create()
              }}>{t.newChat}</button>
            }>
              <nav className="bl-body mansur-history-body" aria-label={t.history}>
                {chat.history.conversations.length === 0 && <p className="mansur-empty">{t.emptyHistory}</p>}
                {chat.history.conversations.map((entry) => (
                  <button className="mansur-thread" type="button" key={entry.id} disabled={chat.busy}
                    aria-current={entry.id === id ? 'true' : undefined} onClick={() => {
                      setDeleting(false)
                      setCloudConsent(false)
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
                {chat.history.hasOlder && <button className="bl-btn mansur-more" disabled={chat.busy}
                  onClick={() => void chat.olderConversations()}>{t.more}</button>}
              </nav>
            </Blade>
            <Blade area="chat" title={t.dialog} actions={id && (
              <button className="bl-btn" disabled={chat.busy} onClick={() => setDeleting(true)}>{t.deleteChat}</button>
            )}>
              {deleting && id && (
                <div className="mansur-delete" role="alertdialog" aria-label={t.deletePrompt}>
                  <p>{t.deletePrompt}</p>
                  <button type="button" className="bl-btn" onClick={() => setDeleting(false)}>{t.cancelDelete}</button>
                  <button type="button" className="bl-btn" onClick={() => {
                    setDeleting(false)
                    void chat.remove(id)
                  }}>{t.confirmDelete}</button>
                </div>
              )}
              <div className="bl-body mansur-transcript" ref={area} role="log" aria-label={t.dialog}
                onScroll={() => {
                  const el = area.current
                  if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
                }}>
                {chat.detail?.hasOlder && <button className="bl-btn mansur-more" disabled={chat.busy}
                  onClick={() => { follow.current = false; void chat.olderTurns() }}>{t.more}</button>}
                {(!chat.detail?.turns.length && !active) && <p className="mansur-empty">{t.emptyDialog}</p>}
                {chat.detail?.turns.map((turn) => <TurnPair key={turn.id} turn={turn} locale={locale} />)}
                {active && <TurnPair turn={active} locale={locale} />}
              </div>
              {chat.error && <p className="mansur-error" role="alert">{errors[locale][chat.error] ?? errors[locale].server_error}</p>}
              <form className="mansur-compose" onSubmit={send}>
                <label htmlFor="message">{t.message}</label>
                <textarea id="message" rows={2} value={draft} maxLength={MAX_MESSAGE}
                  disabled={deleting} onChange={(event) => {
                    setDraft(event.target.value)
                    setCloudConsent(false)
                  }} />
                {!chat.busy && !deleting && !settingsOpen && <VoiceControls key={JSON.stringify([id, locale])}
                  locale={locale} reply={latest?.status === 'completed' ? latest.output : undefined}
                  append={(text) => {
                    setDraft((value) => [value, text].filter(Boolean).join(' ').slice(0, MAX_MESSAGE))
                    setCloudConsent(false)
                  }} />}
                {cloud && <p className="mansur-cloud-notice">{t.cloudTextNotice}</p>}
                {cloud && consentMode === 'per-message' && <label className="mansur-consent">
                  <input type="checkbox" checked={cloudConsent} disabled={chat.busy || chat.settings.cloud === 'disabled'}
                    onChange={(event) => setCloudConsent(event.target.checked)} />
                  {t.sendConsent}
                </label>}
                {cloud && consentMode === 'per-conversation' && !dialogueConsent && id && (
                  <button type="button" className="bl-btn mansur-dialogue-consent"
                    disabled={chat.busy || chat.settings.cloud === 'disabled'}
                    onClick={() => void chat.setConversationConsent(id, true)}>{t.allowDialogueConsent}</button>
                )}
                {active ? <button type="button" className="mansur-primary" disabled={chat.stopping || active.status !== 'running'}
                  onClick={() => void chat.stop()}>{chat.stopping ? t.stopping : t.stop}</button>
                  : <button type="submit" className="mansur-primary" disabled={chat.busy || deleting || !draft.trim() || !canSend}>{t.send}</button>}
                {continuation && !active && <button type="button" className="bl-btn mansur-continue"
                  disabled={chat.busy || deleting || !canSend} onClick={continueReply}>{continuationText[locale]}</button>}
              </form>
            </Blade>
          </main>
        )}
      </Hud>
      {phase === 'boot' && <Boot locale={locale} />}
      {settingsOpen && chat.settings && <SettingsPanel locale={locale} model={model} settings={chat.settings}
        busy={chat.busy} error={chat.error} onClose={() => setSettingsOpen(false)}
        onCreate={async (nextModel, consent) => {
          const created = await chat.create(nextModel, consent)
          if (created) {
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
