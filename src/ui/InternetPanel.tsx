import { useState } from 'react'
import { internetModes, researchLink, researchTargetLimit, searchLanguages, type InternetMode, type InternetProvider,
  type InternetSettings, type ResearchInput, type ResearchSource, type SearchLanguage } from '../../shared/internet'
import type { Locale } from '../../shared/protocol'

import { internetCopy } from '../internet-copy'

const usd = (nanos: number) => '$' + (nanos / 1_000_000_000).toFixed(4)

export function InternetSettingsPanel({ locale, value, busy, save }: {
  locale: Locale
  value: InternetSettings
  busy: boolean
  save: (mode: InternetMode, provider: InternetProvider, confirmed: boolean) => Promise<boolean>
}) {
  const t = internetCopy[locale]
  const [mode, setMode] = useState(value.mode)
  const [provider, setProvider] = useState<InternetProvider>(() => value.availableProviders.includes(value.provider) ? value.provider : 'wikimedia')
  const [confirmed, setConfirmed] = useState(false)
  const changed = mode !== value.mode || provider !== value.provider

  return <details className="mansur-internet-settings">
    <summary>{t.title}</summary>
    <form onSubmit={(event) => {
      event.preventDefault()
      if (changed && (mode === 'off' || confirmed)) void save(mode, provider, confirmed).then((ok) => { if (ok) setConfirmed(false) })
    }}>
      <label>{t.mode}<select value={mode} onChange={(event) => {
        setMode(internetModes.find((item) => item === event.target.value) ?? 'off')
        setConfirmed(false)
      }}>
        {internetModes.map((item) => <option key={item} value={item}>{t[item]}</option>)}
      </select></label>
      <label>{t.provider}<select value={provider} onChange={(event) => {
        setProvider(event.target.value === 'brave' ? 'brave' : 'wikimedia')
        setConfirmed(false)
      }}>
        {value.availableProviders.map((item) => <option key={item} value={item}>{item === 'wikimedia' ? t.free : 'Brave Search'}</option>)}
      </select></label>
      <p>{t.notice}</p>
      {provider === 'brave' && <p>{value.braveRateNanos === null ? t.unknown : `${t.rate} · ${usd(value.braveRateNanos)}`}</p>}
      {value.availableProviders.includes('brave') || value.searchMonthNanos > 0 || value.searchReservedNanos > 0
        ? <p>{t.costs} · {[value.searchDayNanos, value.searchMonthNanos, value.searchReservedNanos].map(usd).join(' / ')}</p> : null}
      {changed && mode !== 'off' && <label className="mansur-consent"><input type="checkbox" checked={confirmed}
        onChange={(event) => setConfirmed(event.target.checked)} />{t.grant}</label>}
      <button type="submit" className="bl-btn" disabled={!changed || (mode !== 'off' && (busy || !confirmed))}>{t.save}</button>
    </form>
  </details>
}

export function ResearchComposer({ locale, mode, disabled, send }: {
  locale: Locale
  mode: Exclude<InternetMode, 'off'>
  disabled: boolean
  send: (input: ResearchInput) => void
}) {
  const t = internetCopy[locale]
  const [kind, setKind] = useState<ResearchInput['kind']>('search')
  const [target, setTarget] = useState('')
  const [language, setLanguage] = useState<SearchLanguage>(locale)
  const [confirmed, setConfirmed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  return <details open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary>{t.research}</summary>
    <div className="mansur-research-fields">
      <label>{t.research}<select value={kind} disabled={disabled} onChange={(event) => {
        setKind(event.target.value === 'fetch' ? 'fetch' : 'search')
        setTarget('')
        setConfirmed(false)
      }}>
        <option value="search">{t.lookUp}</option>
        <option value="fetch">{t.open}</option>
      </select></label>
      {kind === 'search' && <label>{t.language}<select value={language} disabled={disabled} onChange={(event) => {
        setLanguage(searchLanguages.find((item) => item === event.target.value) ?? locale)
        setConfirmed(false)
      }}>
        <option value="kk">Қазақша</option><option value="ru">Русский</option><option value="en">English</option>
      </select></label>}
      <label>{kind === 'search' ? t.terms : t.url}<input value={target} maxLength={kind === 'search' ? 140 : researchTargetLimit}
        disabled={disabled} onChange={(event) => { setTarget(event.target.value); setConfirmed(false) }}
        onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }} /></label>
      <small>{t.private}</small>
      {mode === 'confirm' && <label className="mansur-consent"><input type="checkbox" checked={confirmed} disabled={disabled}
        onChange={(event) => setConfirmed(event.target.checked)} />{t.oneTime}</label>}
      <button type="button" className="bl-btn" disabled={disabled || !target.trim() || (mode === 'confirm' && !confirmed)} onClick={() => {
        send({ kind, target: target.trim(), language, confirmed })
        setConfirmed(false)
        setExpanded(false)
      }}>{kind === 'search' ? t.lookUp : t.open}</button>
    </div>
  </details>
}

export function ResearchSources({ locale, sources, remember }: {
  locale: Locale
  sources: readonly ResearchSource[]
  remember?: (source: ResearchSource) => void
}) {
  const t = internetCopy[locale]
  const formatter = new Intl.DateTimeFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', { dateStyle: 'short', timeZone: 'UTC' })
  return <section className="mansur-research-sources" aria-label={t.sources}>
    <h3>{t.sources}</h3>
    <ol>{sources.map((source) => {
      const url = researchLink(source.url)
      if (!url) return null
      return <li key={source.url}>
        <a href={url.href} target="_blank" rel="noopener noreferrer">{source.title}</a>
        <small>{source.official && `${t.official} · `}{!source.read && `${t.snippet} · `}
          {source.publishedAt && `${t.published} ${source.publishedAt} · `}{t.readAt} {formatter.format(source.retrievedAt)}</small>
        {remember && <button type="button" className="bl-btn" onClick={() => remember(source)}>{t.remember}</button>}
      </li>
    })}</ol>
  </section>
}

export function ResearchSuggestion({ locale, suggested, disabled, send }: {
  locale: Locale
  suggested?: string
  disabled: boolean
  send: (target: string) => void
}) {
  const t = internetCopy[locale]
  const [query, setQuery] = useState('')
  const target = suggested ?? query.trim()
  return <div className="mansur-research-fields">
    {suggested ? <small>{t.publicQuery} · {suggested}</small> : <label>{t.terms}<input value={query} maxLength={140}
      disabled={disabled} onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }} /></label>}
    <button type="button" className="bl-btn" disabled={disabled || !target} onClick={() => send(target)}>{t.answerWithSources}</button>
  </div>
}
