import { useEffect, useRef, useState } from 'react'
import type { ErrorCode, Locale } from '../../shared/protocol'
import { remoteDefaults, type RemoteCommand, type RemotePairing, type RemoteView } from '../../shared/remote'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'
import { remoteCopy } from '../remote-copy'

type Client = ReturnType<typeof conversationApi>['remote']

export function RemotePanel({ client, locale, conversation, onClose }: {
  client: Client; locale: Locale; conversation?: string; onClose: () => void
}) {
  const t = remoteCopy[locale]
  const dialog = useRef<HTMLDialogElement>(null)
  const [view, setView] = useState<RemoteView>()
  const [channel, setChannel] = useState<RemotePairing['channel']>('android')
  const [label, setLabel] = useState('')
  const [flags, setFlags] = useState(remoteDefaults)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState<{ value: string; channel: RemotePairing['channel'] }>()
  const [problem, setProblem] = useState<ErrorCode>()
  const [busy, setBusy] = useState(false)

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let mounted = true
    const poll = () => void client.view().then((data) => { if (mounted) setView(data) }, (error) => {
      if (mounted) setProblem(error instanceof ApiError ? error.code : 'connection_lost')
    })
    poll()
    const timer = setInterval(poll, 2000)
    return () => { mounted = false; clearInterval(timer) }
  }, [client])

  async function manage(command: RemoteCommand) {
    setPassword('')
    setProblem(undefined)
    setBusy(true)
    try {
      const result = await client.manage(command)
      setView(result.view)
      if (result.code && command.action === 'pair') setCode({ value: result.code, channel: command.pairing.channel })
      else setCode(undefined)
    } catch (error) { setProblem(error instanceof ApiError ? error.code : 'connection_lost') }
    finally { setBusy(false) }
  }

  const valid = Boolean(password && !busy)
  const ready = channel === 'android' ? view?.android : view?.telegram && conversation
  return <dialog ref={dialog} className="mansur-model-panel mansur-agent-panel" onClose={onClose} aria-labelledby="remote-title">
    <header className="bl-head"><h2 className="bl-title" id="remote-title">{t.title}</h2>
      <button className="bl-btn" type="button" onClick={() => dialog.current?.close()}>{t.close}</button></header>
    <div className="mansur-model-content">
      {problem && <p role="alert" className="mansur-error">{errors[locale][problem]}</p>}
      {view && <p>{t.android} · {view.android ?? t.statusOff}<br />Telegram · {t.poll[view.telegramStatus]}<br />{t.whatsapp}</p>}
      <form onSubmit={(event) => {
        event.preventDefault()
        if (ready && valid) void manage({ action: 'pair', password, pairing: { channel, label, flags, conversation } })
      }}>
        <label>{t.android} / Telegram<select value={channel} onChange={(event) => {
          setChannel(event.target.value === 'telegram' ? 'telegram' : 'android'); setFlags(remoteDefaults); setCode(undefined)
        }}><option value="android">{t.android}</option><option value="telegram">Telegram</option></select></label>
        <label>{t.label}<input value={label} onChange={(event) => setLabel(event.target.value)} maxLength={64} required /></label>
        {channel === 'telegram' && !conversation && <p>{t.chooseChat}</p>}
        {(['cloud', 'internet', 'voice', ...(channel === 'android' ? ['memory'] : ['notify', 'shareResults'])] as (keyof typeof flags)[]).map((flag) =>
          <label key={flag} className="mansur-check"><input type="checkbox" checked={flags[flag]} onChange={(event) =>
            setFlags({ ...flags, [flag]: event.target.checked })} /> {t.scopes[flag]}</label>)}
        <label>{t.password}<input type="password" value={password} autoComplete="off" onChange={(event) => setPassword(event.target.value)} maxLength={256} /></label>
        <button className="bl-btn" type="submit" disabled={!valid || !ready || !label.trim()}>{t.pair}</button>
      </form>
      {code && <section aria-label={t.code}>
        <p>{t.code}. {code.channel === 'telegram' ? t.telegramCode : t.androidCode}</p>
        <output className="mansur-remote-code">{code.channel === 'telegram' ? '/link ' : ''}{code.value}</output>
      </section>}
      {view?.candidate && <p>ID · {view.candidate.user} / {view.candidate.chat}{' '}
        <button className="bl-btn" type="button" disabled={!valid} onClick={() => {
          if (view.candidate) void manage({ action: 'confirmTelegram', password, user: view.candidate.user, chat: view.candidate.chat })
        }}>{t.confirms}</button></p>}
      {view?.devices.map(({ id, label: name, channel: type, expires }) => <p key={id}>{name} · {type === 'android' ? t.android : 'Telegram'} ·{' '}
        <time dateTime={new Date(expires).toISOString()}>{new Date(expires).toLocaleDateString(locale === 'kk' ? 'kk-KZ' : 'ru-RU')}</time>{' '}
        <button type="button" className="bl-btn" disabled={!valid} onClick={() => void manage({ action: 'revoke', id, password })}>{t.revoke}</button>
      </p>)}
    </div>
  </dialog>
}
