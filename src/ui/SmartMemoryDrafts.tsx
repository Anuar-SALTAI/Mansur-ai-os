import { useState } from 'react'
import type { conversationApi } from '../api'
import { MAX_MESSAGE, type Locale } from '../../shared/protocol'
import { onboardingLimit, projectFields, type MemoryProposal } from '../../shared/persistent-memory'

type Client = ReturnType<typeof conversationApi>['memory']
const words = {
  ru: {
    onboarding: 'Расскажите о себе', story: 'Рассказ о себе', propose: 'Подготовить пакет', proposals: 'Предложения памяти', all: 'Все предложения',
    ordinary: 'Выбрать обычные записи', clear: 'Снять выбор', accept: 'Подтвердить выбранные', discard: 'Отклонить выбранные',
    confirm: 'Подтверждаю выбранные чувствительные записи и изменения',
    sensitive: 'Требует отдельного подтверждения', conflict: 'Заменяет существующие сведения', before: 'Сейчас в памяти',
    none: 'Новых предложений нет.', found: 'Предложений подготовлено', saved: 'Записей сохранено', rejected: 'Предложений отклонено',
    draft: 'Перенести в облачный диалог', proposedValue: 'Предлагаемое значение',
  },
  kk: {
    onboarding: 'Өзіңіз туралы айтыңыз', story: 'Өзіңіз туралы әңгіме', propose: 'Топтама дайындау', proposals: 'Жад ұсыныстары', all: 'Барлық ұсыныстар',
    ordinary: 'Қарапайым жазбаларды таңдау', clear: 'Таңдауды алып тастау', accept: 'Таңдалғанды растау', discard: 'Таңдалғанды қабылдамау',
    confirm: 'Таңдалған сезімтал жазбалар мен өзгерістерді растаймын',
    sensitive: 'Бөлек растау қажет', conflict: 'Бұрынғы мәліметті ауыстырады', before: 'Жадтағы ағымдағы жазба',
    none: 'Жаңа ұсыныс жоқ.', found: 'Ұсыныс дайындалды', saved: 'Жазба сақталды', rejected: 'Ұсыныс қабылданбады',
    draft: 'Бұлттағы диалогке көшіру', proposedValue: 'Ұсынылған мән',
  },
}

export function SmartMemoryDrafts({ locale, client, proposals, busy, enabled, batchId, action, refresh, notify, categories, fields, onStoryDraft }: {
  locale: Locale
  client: Client
  proposals: MemoryProposal[]
  busy: boolean
  enabled: boolean
  batchId?: string
  action: (work: () => Promise<void>) => Promise<void>
  refresh: () => void
  notify: (message: string) => void
  categories: Readonly<Record<string, string>>
  fields: readonly string[]
  onStoryDraft?: (story: string) => void
}) {
  const t = words[locale]
  const [story, setStory] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [confirmed, setConfirmed] = useState(false)
  const [currentBatch, setCurrentBatch] = useState(batchId)
  const current = currentBatch ? proposals.filter((item) => item.batchId === currentBatch) : proposals
  const chosen = current.filter(({ id }) => selected.includes(id))
  const needsConfirmation = chosen.some(({ sensitive, conflict }) => sensitive || conflict)

  function resolve(accept: boolean) {
    void action(async () => {
      const result = await client.resolve(chosen.map(({ id }) => id), accept, accept, confirmed)
      setSelected([])
      setConfirmed(false)
      refresh()
      const values = result.entries.slice(0, 3).map(({ title, text, project }) => [title, text || project?.stage].filter(Boolean).join(' — '))
      const details = values.length ? ` · ${values.join(', ')}` : ''
      notify(accept ? `${t.saved} · ${result.saved}${details}` : `${t.rejected} · ${result.processed}`)
    })
  }

  return <>
    {enabled && <details>
      <summary>{t.onboarding}</summary>
      <form className="mansur-memory-form" onSubmit={(event) => {
        event.preventDefault()
        void action(async () => {
          const result = await client.onboarding(story.trim())
          if (result.batchId) setCurrentBatch(result.batchId)
          setStory('')
          setSelected([])
          setConfirmed(false)
          refresh()
          notify(result.proposed ? `${t.found} · ${result.proposed}` : t.none)
        })
      }}>
        <label>{t.story}<textarea aria-label={t.story} maxLength={onboardingLimit} rows={6} value={story}
          onChange={(event) => setStory(event.target.value)} /></label>
        <button className="bl-btn" type="submit" disabled={busy || !story.trim()}>{t.propose}</button>
        {onStoryDraft && <button className="bl-btn" type="button" disabled={busy || !story.trim() || story.trim().length > MAX_MESSAGE}
          onClick={() => onStoryDraft(story.trim())}>{t.draft}</button>}
      </form>
    </details>}
    {proposals.length > 0 && <section aria-label={t.proposals} className="mansur-memory-results">
      <h3>{t.proposals} · {current.length}</h3>
      <div className="mansur-voice-controls">
        {currentBatch && <button className="bl-btn" type="button" disabled={busy}
          onClick={() => { setCurrentBatch(undefined); setSelected([]); setConfirmed(false) }}>{t.all}</button>}
        <button className="bl-btn" type="button" disabled={busy || !current.length} onClick={() => {
          setSelected(current.filter((item) => !item.sensitive && !item.conflict).map(({ id }) => id))
          setConfirmed(false)
        }}>{t.ordinary}</button>
        <button className="bl-btn" type="button" disabled={busy || !chosen.length}
          onClick={() => { setSelected([]); setConfirmed(false) }}>{t.clear}</button>
      </div>
      {current.map(({ id, draft, evidence, sensitive, conflict, concept, target, before }) => <article key={id}>
        <label><input type="checkbox" checked={selected.includes(id)} disabled={busy} onChange={(event) => {
          const checked = event.target.checked
          setSelected((selectedIds) => {
            if (!checked) return selectedIds.filter((item) => item !== id)
            const competing = new Set(current.filter((item) => (concept && item.concept === concept) ||
              (target && item.target?.id === target.id)).map((item) => item.id))
            return [...selectedIds.filter((item) => !competing.has(item)), id]
          })
          setConfirmed(false)
        }} /> {draft.title}</label>
        <p>{categories[draft.category]}{sensitive || conflict ? ` · ${conflict ? t.conflict : t.sensitive}` : ''}</p>
        {before && conflict && <details>
          <summary>{t.before}</summary>
          <p className="mansur-memory-content">{before.text}</p>
          {before.project && <dl>{projectFields.map((key, index) => before.project?.[key] &&
            <div key={key}><dt>{fields[index]}</dt><dd>{before.project[key]}</dd></div>)}</dl>}
        </details>}
        <p className="mansur-memory-content">{evidence}</p>
        {draft.text && draft.text !== evidence && <p className="mansur-memory-content">{t.proposedValue} · {draft.text}</p>}
        {draft.project && <dl>{projectFields.map((key, index) => draft.project?.[key] &&
          <div key={key}><dt>{fields[index]}</dt><dd>{draft.project[key]}</dd></div>)}</dl>}
      </article>)}
      {needsConfirmation && <p><label><input type="checkbox" checked={confirmed} disabled={busy}
        onChange={(event) => setConfirmed(event.target.checked)} /> {t.confirm}</label></p>}
      <div className="mansur-voice-controls">
        <button className="mansur-primary" type="button" disabled={busy || !enabled || !chosen.length || (needsConfirmation && !confirmed)}
          onClick={() => resolve(true)}>{t.accept}</button>
        <button className="bl-btn" type="button" disabled={busy || !chosen.length} onClick={() => resolve(false)}>{t.discard}</button>
      </div>
    </section>}
  </>
}
