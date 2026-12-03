import { useEffect, useRef, useState } from 'react'
import {
  memoryCategories, memoryTextLimit, memoryTitleLimit, projectFieldLimit, projectFields,
  type MemoryCategory, type MemoryDraft, type MemoryEntry, type MemoryPage, type MemoryPolicy, type MemoryPreview, type ProjectDetails,
} from '../../shared/persistent-memory'
import type { ErrorCode, Locale } from '../../shared/protocol'
import { ApiError, type conversationApi } from '../api'
import { copy, errors } from '../i18n'

const labels = {
  ru: {
    close: 'Закрыть', local: 'Использовать долговременную память в диалогах',
    cloud: 'Разрешить облачной модели использовать отмеченные записи', confirmCloud: 'Я разрешаю передавать отмеченные записи облачной модели, включая запрос оценки токенов',
    dialogue: 'Использовать память в текущем диалоге', savePermissions: 'Сохранить разрешения',
    categories: ['Профиль', 'Предпочтения', 'События и разговоры', 'Проекты', 'Факты', 'Планы и задачи'],
    project: ['Цель', 'Текущий этап', 'Выполненные задачи', 'Решения', 'Следующие действия', 'Проблемы и ограничения'],
    all: 'Все категории', category: 'Категория', search: 'Поиск по памяти', previousPage: 'Предыдущая страница', nextPage: 'Следующая страница',
    add: 'Добавить запись', edit: 'Изменить', remove: 'Удалить', cancel: 'Отмена', title: 'Название', text: 'Содержание',
    archived: 'В архиве', active: 'Подтверждена', archive: 'Убрать запись из контекста и перенести в архив',
    entryCloud: 'Разрешить передачу этой записи облачной модели', review: 'Проверил запись и подтверждаю сохранение',
    deletion: 'Подтверждаю удаление этой записи', save: 'Сохранить запись', delete: 'Удалить запись',
    saved: 'Запись сохранена.', deleted: 'Запись удалена.', permissionsSaved: 'Разрешения сохранены.',
    recent: 'Недавние диалоги', unnamed: 'Без названия', draft: 'Проверьте предложенный текст, выберите категорию и укажите название.',
    chooseEdit: 'Выберите запись для изменения.', chooseDelete: 'Выберите запись для удаления.',
    found: 'Найдено', empty: 'Записей нет.', export: 'Скачать записи JSON', exported: 'Экспорт подготовлен.',
    manual: 'Ручной ввод', conversation: 'Из диалога', created: 'Создана', updated: 'Обновлена', localOnly: 'Локальная',
    cloudMark: 'Разрешена для облака', exportHint: 'Файл экспорта содержит записи открытым текстом.',
    filter: 'Искать', searchHint: 'Поиск по тексту среди подтверждённых записей',
  },
  kk: {
    close: 'Жабу', local: 'Диалогтерде ұзақ мерзімді жадты пайдалану',
    cloud: 'Белгіленген жазбаларды бұлттық модельге пайдалануға рұқсат беру',
    confirmCloud: 'Белгіленген жазбаларды бұлттық модельге, соның ішінде токен санын бағалау сұрауына жіберуге рұқсат беремін',
    dialogue: 'Ағымдағы диалогте жадты пайдалану', savePermissions: 'Рұқсаттарды сақтау',
    categories: ['Профиль', 'Қалаулар', 'Оқиғалар мен әңгімелер', 'Жобалар', 'Деректер', 'Жоспарлар мен тапсырмалар'],
    project: ['Мақсат', 'Ағымдағы кезең', 'Орындалған тапсырмалар', 'Шешімдер', 'Келесі әрекеттер', 'Мәселелер мен шектеулер'],
    all: 'Барлық санаттар', category: 'Санат', search: 'Жадтан іздеу', previousPage: 'Алдыңғы бет', nextPage: 'Келесі бет',
    add: 'Жазба қосу', edit: 'Өзгерту', remove: 'Өшіру', cancel: 'Бас тарту', title: 'Атауы', text: 'Мазмұны',
    archived: 'Мұрағатта', active: 'Расталды', archive: 'Жазбаны мәтінмәннен алып тастап, мұрағатқа жіберу',
    entryCloud: 'Осы жазбаны бұлттық модельге беруге рұқсат ету', review: 'Жазбаны тексердім, сақтауды растаймын',
    deletion: 'Осы жазбаны өшіруді растаймын', save: 'Жазбаны сақтау', delete: 'Жазбаны өшіру',
    saved: 'Жазба сақталды.', deleted: 'Жазба өшірілді.', permissionsSaved: 'Рұқсаттар сақталды.',
    recent: 'Соңғы диалогтер', unnamed: 'Атауы жоқ', draft: 'Ұсынылған мәтінді тексеріп, санатты таңдаңыз және атау беріңіз.',
    chooseEdit: 'Өзгертетін жазбаны таңдаңыз.', chooseDelete: 'Өшіретін жазбаны таңдаңыз.',
    found: 'Табылды', empty: 'Жазба жоқ.', export: 'JSON жазбаларын жүктеу', exported: 'Экспорт дайын.',
    manual: 'Қолмен енгізілді', conversation: 'Диалогтен', created: 'Жасалды', updated: 'Жаңартылды', localOnly: 'Жергілікті',
    cloudMark: 'Бұлтқа рұқсат берілген', exportHint: 'Экспорт файлы жазбаларды ашық мәтінмен сақтайды.',
    filter: 'Іздеу', searchHint: 'Расталған жазбалар мәтінінен іздеу',
  },
} as const

type Client = ReturnType<typeof conversationApi>['memory']
const blankProject = (): ProjectDetails => ({ goal: '', stage: '', completed: '', decisions: '', next: '', issues: '' })
const blank = (text = ''): MemoryDraft => ({ category: 'facts', title: '', text, status: 'confirmed', cloudAllowed: false })

export function MemoryPanel({ locale, client, conversation, preview, close, openDialogue }: {
  locale: Locale
  client: Client
  conversation?: string
  preview?: MemoryPreview
  close: () => void
  openDialogue: (id: string) => void
}) {
  const t = labels[locale]
  const dialog = useRef<HTMLDialogElement>(null)
  const [page, setPage] = useState<MemoryPage>()
  const [policyDraft, setPolicyDraft] = useState<MemoryPolicy>()
  const [confirmedCloud, setConfirmedCloud] = useState(false)
  const [category, setCategory] = useState<MemoryCategory | ''>(preview?.category ?? '')
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ErrorCode>()
  const [notice, setNotice] = useState('')
  const [draft, setDraft] = useState<MemoryDraft | null>(() => preview?.command === 'remember' ? blank(preview.text) : null)
  const [existing, setExisting] = useState<MemoryEntry>()
  const [source, setSource] = useState(preview?.source)
  const [removal, setRemoval] = useState<MemoryEntry>()
  const [approved, setApproved] = useState(false)
  const date = new Intl.DateTimeFormat(locale === 'ru' ? 'ru-RU' : 'kk-KZ', { dateStyle: 'medium' })

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let live = true
    void client.page(query, category, offset, conversation).then((result) => {
      if (!live) return
      setPage(result)
      setLoaded(true)
    }, (reason: unknown) => {
      if (live) setError(reason instanceof ApiError ? reason.code : 'connection_lost')
    })
    return () => { live = false }
  }, [client, query, category, offset, conversation, revision])

  async function action(work: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setNotice('')
    setError(undefined)
    try { await work() } catch (reason) { setError(reason instanceof ApiError ? reason.code : 'connection_lost') }
    finally { setBusy(false) }
  }

  function begin(entry?: MemoryEntry) {
    setExisting(entry)
    setSource(undefined)
    setRemoval(undefined)
    setDraft(entry ?? { ...blank(), ...(category && { category, ...(category === 'projects' && { project: blankProject() }) }) })
    setApproved(false)
    setNotice('')
    setError(undefined)
  }

  function change(next: Partial<MemoryDraft>) {
    setDraft((current) => current && { ...current, ...next })
    setApproved(false)
  }

  const policy = policyDraft ?? page?.policy
  const needsCloudConfirmation = Boolean(policy?.cloudAllowed && !page?.policy.cloudAllowed)
  const refreshing = () => setRevision((value) => value + 1)
  return <dialog ref={dialog} className="mansur-model-panel mansur-memory-panel" aria-labelledby="memory-title" onClose={close}>
    <header className="bl-head">
      <h2 id="memory-title" className="bl-title">{copy[locale].memorySettings}</h2>
      <button type="button" className="bl-btn" onClick={close}>{t.close}</button>
    </header>
    <div className="mansur-model-content">
      {error && <p role="alert" className="mansur-error">{errors[locale][error]}</p>}
      {notice && <p role="status">{notice}</p>}
      {policy && <form className="mansur-memory-form" onSubmit={(event) => {
        event.preventDefault()
        void action(async () => {
          const saved = await client.policy(policy, confirmedCloud)
          setPage((previous) => previous && { ...previous, policy: saved })
          setPolicyDraft(undefined)
          setConfirmedCloud(false)
          setNotice(t.permissionsSaved)
        })
      }}>
        <label><input type="checkbox" checked={policy.enabled} disabled={busy} onChange={(event) => {
          setPolicyDraft({ enabled: event.target.checked, cloudAllowed: event.target.checked && policy.cloudAllowed })
          setConfirmedCloud(false)
        }} />{t.local}</label>
        <label><input type="checkbox" checked={policy.cloudAllowed} disabled={busy || !policy.enabled} onChange={(event) => {
          setPolicyDraft({ ...policy, cloudAllowed: event.target.checked })
          setConfirmedCloud(false)
        }} />{t.cloud}</label>
        {needsCloudConfirmation && <label><input type="checkbox" checked={confirmedCloud} onChange={(event) => setConfirmedCloud(event.target.checked)} />{t.confirmCloud}</label>}
        <button className="bl-btn" type="submit" disabled={busy || !policyDraft || (needsCloudConfirmation && !confirmedCloud)}>{t.savePermissions}</button>
        {conversation && page?.dialogueEnabled !== undefined && <label>
          <input type="checkbox" checked={page.dialogueEnabled} disabled={busy} onChange={(event) => {
            const enabled = event.target.checked
            void action(async () => {
              const result = await client.dialogue(conversation, enabled)
              setPage((previous) => previous && { ...previous, dialogueEnabled: result.memoryEnabled })
              setNotice(t.permissionsSaved)
            })
          }} />{t.dialogue}
        </label>}
      </form>}
      {preview?.recent && <section>
        <h3>{t.recent}</h3>
        <ul>{preview.recent.map((item) => <li key={item.id}>
          <button className="bl-btn" type="button" onClick={() => openDialogue(item.id)}>{item.title || t.unnamed}</button>
          <time dateTime={new Date(item.updatedAt).toISOString()}>{date.format(item.updatedAt)}</time>
        </li>)}</ul>
      </section>}
      {preview?.command === 'edit' && !draft && <p>{t.chooseEdit}</p>}
      {preview?.command === 'forget' && !removal && <p>{t.chooseDelete}</p>}
      {draft && <form className="mansur-memory-form" onSubmit={(event) => {
        event.preventDefault()
        void action(async () => {
          await client.save(draft, approved, source, existing)
          setDraft(null)
          setExisting(undefined)
          setOffset(0)
          setNotice(t.saved)
          refreshing()
        })
      }}>
        {preview?.command === 'remember' && !existing && <p>{t.draft}</p>}
        <label>{t.category}
          <select aria-label={t.category} value={draft.category} onChange={(event) => {
            const next = event.target.value as MemoryCategory
            change({ category: next, project: next === 'projects' ? blankProject() : undefined })
          }}>{memoryCategories.map((item, index) => <option key={item} value={item}>{t.categories[index]}</option>)}</select>
        </label>
        <label>{t.title}<input required maxLength={memoryTitleLimit} value={draft.title} onChange={(event) => change({ title: event.target.value })} /></label>
        <label>{t.text}<textarea aria-label={t.text} required={!draft.project} maxLength={memoryTextLimit} rows={3}
          value={draft.text} onChange={(event) => change({ text: event.target.value })} /></label>
        {draft.project && projectFields.map((key, index) => <label key={key}>{t.project[index]}
          <textarea aria-label={t.project[index]} required={key === 'goal'} maxLength={projectFieldLimit} rows={2} value={draft.project?.[key] ?? ''}
            onChange={(event) => change({ project: { ...(draft.project ?? blankProject()), [key]: event.target.value } })} />
        </label>)}
        {existing && <label><input type="checkbox" checked={draft.status === 'archived'}
          onChange={(event) => change({ status: event.target.checked ? 'archived' : 'confirmed', cloudAllowed: !event.target.checked && draft.cloudAllowed })} />{t.archive}</label>}
        <label><input type="checkbox" checked={draft.cloudAllowed} disabled={draft.status === 'archived'}
          onChange={(event) => change({ cloudAllowed: event.target.checked })} />{t.entryCloud}</label>
        <label><input required type="checkbox" checked={approved} onChange={(event) => setApproved(event.target.checked)} />{t.review}</label>
        <div className="mansur-voice-controls">
          <button className="mansur-primary" type="submit" disabled={busy || !approved || !draft.title.trim()}>{t.save}</button>
          <button className="bl-btn" type="button" disabled={busy} onClick={() => setDraft(null)}>{t.cancel}</button>
        </div>
      </form>}
      {removal && <form className="mansur-memory-form" onSubmit={(event) => {
        event.preventDefault()
        void action(async () => {
          await client.remove(removal, approved)
          setRemoval(undefined)
          setApproved(false)
          setOffset(0)
          refreshing()
          setNotice(t.deleted)
        })
      }}>
        <strong>{removal.title}</strong>
        <label><input required type="checkbox" checked={approved} onChange={(event) => setApproved(event.target.checked)} />{t.deletion}</label>
        <div className="mansur-voice-controls">
          <button className="mansur-primary" type="submit" disabled={busy || !approved}>{t.delete}</button>
          <button className="bl-btn" type="button" disabled={busy} onClick={() => setRemoval(undefined)}>{t.cancel}</button>
        </div>
      </form>}
      <form className="mansur-memory-form" onSubmit={(event) => {
        event.preventDefault()
        setOffset(0)
        setQuery(queryInput.trim())
      }}>
        <label>{t.search}<input maxLength={200} value={queryInput} onChange={(event) => setQueryInput(event.target.value)} placeholder={t.searchHint} /></label>
        <label>{t.category}<select aria-label={t.category} value={category} onChange={(event) => { setCategory(event.target.value as MemoryCategory | ''); setOffset(0) }}>
          <option value="">{t.all}</option>
          {memoryCategories.map((item, index) => <option key={item} value={item}>{t.categories[index]} ({page?.counts[item] ?? 0})</option>)}
        </select></label>
        <div className="mansur-voice-controls">
          <button className="bl-btn" type="submit">{t.filter}</button>
          <button className="bl-btn" type="button" disabled={busy} onClick={() => begin()}>{t.add}</button>
        </div>
      </form>
      {loaded && page && <section className="mansur-memory-results">
        <p>{t.found} {page.total}</p>
        {!page.entries.length && <p>{t.empty}</p>}
        {page.entries.map((entry) => <article key={entry.id}>
          <h3>{entry.title}</h3>
          <p>{t.categories[memoryCategories.indexOf(entry.category)]} · {entry.status === 'confirmed' ? t.active : t.archived}
            {' · '}{entry.cloudAllowed ? t.cloudMark : t.localOnly}</p>
          {entry.text && <p className="mansur-memory-content">{entry.text}</p>}
          {entry.project && <dl>{projectFields.map((key, index) => entry.project?.[key] && <div key={key}>
            <dt>{t.project[index]}</dt><dd>{entry.project[key]}</dd>
          </div>)}</dl>}
          <p><small>{entry.source.kind === 'manual' ? t.manual : t.conversation} · {t.created} {date.format(entry.createdAt)}
            {' · '}{t.updated} {date.format(entry.updatedAt)}</small></p>
          <div className="mansur-voice-controls">
            <button className="bl-btn" type="button" disabled={busy} onClick={() => begin(entry)}>{t.edit}</button>
            <button className="bl-btn" type="button" disabled={busy} onClick={() => {
              setDraft(null)
              setRemoval(entry)
              setApproved(false)
              setNotice('')
              setError(undefined)
            }}>{t.remove}</button>
          </div>
        </article>)}
        <div className="mansur-voice-controls">
          {offset > 0 && <button type="button" className="bl-btn" onClick={() => setOffset(Math.max(0, offset - 20))}>{t.previousPage}</button>}
          {offset + 20 < page.total && <button type="button" className="bl-btn" onClick={() => setOffset(offset + 20)}>{t.nextPage}</button>}
        </div>
      </section>}
      <button type="button" className="bl-btn" disabled={busy} onClick={() => void action(async () => {
        const url = URL.createObjectURL(await client.export())
        const link = document.createElement('a')
        link.href = url
        link.download = 'mansur-memory.json'
        dialog.current?.appendChild(link)
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
        setNotice(t.exported)
      })}>{t.export}</button>
      <p>{t.exportHint}</p>
    </div>
  </dialog>
}
