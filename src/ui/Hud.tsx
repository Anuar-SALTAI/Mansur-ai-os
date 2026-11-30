import type { ReactNode } from 'react'
import type { CloudState, Locale } from '../../shared/protocol'
import { copy } from '../i18n'
import { phaseColor, useStore } from '../store'
import { voiceLabels } from '../voice/labels'
import { BladeSweep } from './Blades'

const corners = ['tl', 'tr', 'bl', 'br'] as const

export function Hud({ locale, onLocale, provider, onSettings, onVoiceSettings, children }: {
  locale: Locale
  onLocale: (value: Locale) => void
  provider: CloudState | 'local' | null
  onSettings?: () => void
  onVoiceSettings?: () => void
  children: ReactNode
}) {
  const phase = useStore((s) => s.phase)
  const lite = useStore((s) => s.lite)
  const setLite = useStore((s) => s.setLite)
  const t = copy[locale]

  return (
    <div className={`hud mansur-hud${lite ? ' mansur-lite' : ''}`} style={{ '--accent': phaseColor[phase] } as React.CSSProperties}>
      <BladeSweep />
      {corners.map((corner) => <span className={`corner corner-${corner}`} aria-hidden="true" key={corner} />)}
      <header className="hud-top mansur-top">
        <h1 className="brand-mark">{t.app}</h1>
        <div className="mansur-settings">
          <div className="status" role="status"><span className="dot" />{t[phase]}</div>
          <label className="mansur-toggle">
            <input type="checkbox" checked={lite} onChange={(event) => setLite(event.target.checked)} />
            {t.graphics}
          </label>
          {onSettings && <button type="button" className="bl-btn" onClick={onSettings}>{t.modelSettings}</button>}
          {onVoiceSettings && <button type="button" className="bl-btn" onClick={onVoiceSettings}>{voiceLabels[locale].title}</button>}
          <select aria-label={t.language} value={locale} onChange={(event) => onLocale(event.target.value === 'kk' ? 'kk' : 'ru')}>
            <option value="kk" lang="kk">Қазақша</option>
            <option value="ru" lang="ru">Русский</option>
          </select>
        </div>
      </header>
      {children}
      {provider && (
        <footer className="mansur-footer">
          <span>{t.provider}</span>
          <span data-provider={provider} role="status">{t[provider]}</span>
        </footer>
      )}
    </div>
  )
}
