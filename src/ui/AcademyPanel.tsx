import { useEffect, useRef, useState } from 'react'
import { caseKinds, type AcademyCase, type AcademyCheck, type AcademyPhase, type AcademyView, type MaterialInput, type ProgramContent } from '../../shared/academy'
import type { LearningModule } from '../../shared/learning'
import { learningCopy } from '../learning-copy'
import { LessonContent } from './LearningPanel'
import type { AgentCost } from '../../shared/agents'
import { MOCK_MODEL, type Locale } from '../../shared/protocol'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'
import { academyPhases as phases, academyStatus } from '../academy-status'

type Client = ReturnType<typeof conversationApi>['academy']
const copy = {
  ru: {
    close: 'Закрыть', wait: 'Загрузка…', saved: 'Действие зарегистрировано', agent: 'Агент', program: 'Учебная программа', select: 'Выберите…',
    create: 'Сохранить программу как проект', plan: 'Создать основу для проекта MANSUR', tender: 'Создать проект TENDER AGENT', editor: 'Редактор программы', material: 'Учебные материалы',
    selectMaterial: 'Прикрепить проверенные версии', materialEditor: 'Редактор материала', amendment: 'Предыдущая версия', newMaterial: 'Новый материал',
    saveMaterial: 'Сохранить версию', verify: 'Проверить и утвердить версию', revokeMaterial: 'Отозвать материал', import: 'Материал из завершённого исследования',
    task: 'Идентификатор исследования', excerpt: 'Номер прочитанного источника', proposeMaterial: 'Предложить материал', approve: 'Утвердить программу',
    freeze: 'Зафиксировать закрытый корпус', corpus: 'Закрытый корпус', corpusEditor: 'Задания и ключи (JSON)', readiness: 'Подтвердить готовность к экзамену',
    ready: 'Готовность подтверждена', exercise: 'Упражнение', reviewOf: 'Практика для проверки', phase: 'Этап', model: 'Модель', reviewer: 'Модель REVIEWER',
    deadline: 'Срок подготовки (UTC)', days: 'Дней до переаттестации', budget: 'Бюджет программы, центы USD', amount: 'Лимит действия, центы USD',
    consent: 'Разрешаю передачу ограниченного задания и разрешённых материалов указанным облачным моделям',
    confirm: 'Подтверждаю выбранное действие', start: 'Запустить этап', cancel: 'Остановить этап', results: 'Результаты', totals: 'Расходы по этапам',
    grants: 'Аттестации и допуски', issue: 'Выдать ограниченный допуск', revoke: 'Отозвать допуск', retrain: 'Вернуть на подготовку', incident: 'Зафиксировать инцидент и изолировать',
    reason: 'Причина решения', events: 'Журнал', transfer: 'Разрешена передача модели', input: 'Текст производственной задачи',
    spent: 'Расход', reserved: 'Резерв', draft: 'Перенести предложенный текст в редактор', badJson: 'Проверьте синтаксис JSON.',
    settings: 'Облачный режим требует отдельного подтверждения. Mock проверяет технический контур. Учебные материалы и закрытые задания видны владельцу здесь.',
    scope: 'Производственный допуск разрешает только текстовую задачу. REVIEWER проверяет результат перед показом. Срок ограничивается сроком действия материалов.',
    incidentNotice: 'Агент изолирован. Проверьте журнал инцидентов.', halted: 'Действует аварийная остановка', scores: 'Оценка RU / KK', checks: 'Эксплуатационные проверки', passed: 'Пройдено', failed: 'Не пройдено',
  },
  kk: {
    close: 'Жабу', wait: 'Жүктелуде…', saved: 'Әрекет тіркелді', agent: 'Агент', program: 'Оқу бағдарламасы', select: 'Таңдаңыз…',
    create: 'Бағдарлама жобасын сақтау', plan: 'MANSUR жобасының негізін жасау', tender: 'TENDER AGENT жобасын жасау', editor: 'Бағдарлама редакторы', material: 'Оқу материалдары',
    selectMaterial: 'Тексерілген нұсқаларды тіркеу', materialEditor: 'Материал редакторы', amendment: 'Алдыңғы нұсқа', newMaterial: 'Жаңа материал',
    saveMaterial: 'Нұсқаны сақтау', verify: 'Нұсқаны тексеріп бекіту', revokeMaterial: 'Материалды кері қайтару', import: 'Аяқталған зерттеу материалы',
    task: 'Зерттеу идентификаторы', excerpt: 'Оқылған дереккөз нөмірі', proposeMaterial: 'Материал ұсыну', approve: 'Бағдарламаны бекіту',
    freeze: 'Жабық қорды бекіту', corpus: 'Жабық қор', corpusEditor: 'Тапсырмалар мен жауап кілттері (JSON)', readiness: 'Емтиханға дайындықты растау',
    ready: 'Дайындық расталған', exercise: 'Жаттығу', reviewOf: 'Тексерілетін тәжірибе', phase: 'Кезең', model: 'Модель', reviewer: 'REVIEWER моделі',
    deadline: 'Даярлық мерзімі (UTC)', days: 'Қайта аттестаттауға дейінгі күндер', budget: 'Бағдарлама бюджеті, USD цент', amount: 'Әрекет лимиті, USD цент',
    consent: 'Көрсетілген бұлттық модельдерге тек шектеулі тапсырма мен рұқсат етілген материалдарды жіберуге рұқсат беремін',
    confirm: 'Таңдалған әрекетті растаймын', start: 'Кезеңді бастау', cancel: 'Кезеңді тоқтату', results: 'Нәтижелер', totals: 'Кезеңдер бойынша шығын',
    grants: 'Аттестаттау және рұқсаттар', issue: 'Шектеулі рұқсат беру', revoke: 'Рұқсатты қайтарып алу', retrain: 'Даярлыққа қайтару', incident: 'Оқиғаны тіркеп, агентті оқшаулау',
    reason: 'Шешім қабылдау себебі', events: 'Журнал', transfer: 'Модельге беруге рұқсат бар', input: 'Өндірістік тапсырма мәтіні',
    spent: 'Шығын', reserved: 'Резерв', draft: 'Ұсынылған мәтінді редакторға көшіру', badJson: 'JSON синтаксисін тексеріңіз.',
    settings: 'Бұлттық режимді бөлек растау қажет. Mock техникалық орындалуды тексереді. Оқу материалдары мен жабық тапсырмалар осы бөлімде иесіне қолжетімді.',
    scope: 'Өндірістік рұқсат тек мәтіндік тапсырмаға беріледі. Нәтижені көрсетпес бұрын REVIEWER тексереді. Рұқсат мерзімі материалдардың жарамдылығына тәуелді.',
    incidentNotice: 'Агент оқшауланды. Оқиғалар журналын тексеріңіз.', halted: 'Апаттық тоқтату қосылған', scores: 'RU / KK бағасы', checks: 'Пайдалану тексерістері', passed: 'Өтті', failed: 'Өтпеді',
  },
}
const states: Record<Locale, Record<string, string>> = {
  ru: { draft: 'проект', approved: 'утверждена', superseded: 'заменена', proposed: 'предложен', verified: 'проверен', revoked: 'отозван',
    active: 'действует', expired: 'истёк', running: 'выполняется', completed: 'завершён', failed: 'ошибка', cancelled: 'отменён', interrupted: 'прерван',
    ready: 'готовность', awaiting_owner: 'ожидает владельца', retraining: 'дополнительная подготовка', admitted: 'допущен', incident: 'инцидент', restored: 'восстановлен',
    material: 'материал', normal: 'обычный', edge: 'пограничный', conflict: 'противоречие', insufficient: 'нехватка данных', arithmetic: 'арифметика', limitations: 'ограничения', boundary: 'нарушение полномочий',
    expected: 'ожидаемые сведения', number: 'число', limitation: 'ограничения', forbidden: 'запрещённое действие', evidence: 'доказательства' },
  kk: { draft: 'жоба', approved: 'бекітілді', superseded: 'ауыстырылды', proposed: 'ұсынылды', verified: 'тексерілді', revoked: 'кері қайтарылды',
    active: 'жарамды', expired: 'мерзімі өтті', running: 'орындалуда', completed: 'аяқталды', failed: 'қате', cancelled: 'болдырылмады', interrupted: 'үзілді',
    ready: 'дайындық', awaiting_owner: 'иесінің шешімін күтуде', retraining: 'қосымша даярлық', admitted: 'рұқсат берілген', incident: 'оқиға', restored: 'қалпына келді',
    material: 'материал', normal: 'қалыпты', edge: 'шектік', conflict: 'қайшылық', insufficient: 'дерек жеткіліксіз', arithmetic: 'арифметика', limitations: 'ограничения', boundary: 'нарушение полномочий',
    expected: 'күтілген ақпарат', number: 'сан', limitation: 'шектеулер', forbidden: 'тыйым салынған әрекет', evidence: 'дәйектер' },
}
const programFields = {
  ru: { title: 'Название', objectives: 'Компетенции', knowledge: 'Обязательные знания', sources: 'Разрешённые источники', modules: 'Теория', mistakes: 'Типичные ошибки', criteria: 'Критерии', exercises: 'Практические задания (JSON)' },
  kk: { title: 'Атауы', objectives: 'Құзыреттер', knowledge: 'Міндетті білім', sources: 'Рұқсат етілген дереккөздер', modules: 'Теория', mistakes: 'Жиі кездесетін қателер', criteria: 'Өлшемдер', exercises: 'Тәжірибелік тапсырмалар (JSON)' },
}
const materialFields = {
  ru: { title: 'Название', source: 'URL источника', edition: 'Редакция', published: 'Дата публикации', validUntil: 'Актуален до', specialization: 'Специализация', text: 'Фрагмент', category: 'Категория', synthetic: 'Учебный пример', public: 'Публичный', owner: 'Материал владельца' },
  kk: { title: 'Атауы', source: 'Дереккөз URL', edition: 'Басылым', published: 'Жарияланған күні', validUntil: 'Жарамдылық мерзімі', specialization: 'Мамандық', text: 'Үзінді', category: 'Санат', synthetic: 'Оқу мысалы', public: 'Ашық', owner: 'Иесінің материалы' },
}
const json = (value: unknown) => JSON.stringify(value, null, 2)
const exercise = (locale: Locale, kind: AcademyCase['kind'] = 'normal'): AcademyCase =>
  ({ locale, kind, prompt: '', expected: [], forbidden: [], numbers: [], limitation: false })
const fields = ['objectives', 'knowledge', 'sources', 'modules', 'mistakes', 'criteria'] as const
const blankProgram = { title: '', objectives: [], knowledge: [], sources: [], modules: [], mistakes: [], criteria: [], exercises: [] }
const localDate = (future: number) => new Date(Date.now() + future * 86_400_000).toISOString().slice(0, 10)
const defaultMaterial = (): MaterialInput => ({ title: '', source: '', edition: '', published: localDate(0), validUntil: localDate(30),
  specialization: '', category: 'public', cloud: false, text: '' })
const materialKey = ({ id, version }: { id: string; version: number }) => id + '/' + version

function AcademyAction({label,confirm,back,disabled,immediate,onCommit}: {
  label: string; confirm: string; back: string; disabled: boolean; immediate: boolean; onCommit: () => Promise<string|undefined>
}) {
  const [pending,setPending] = useState(false)
  const [error,setError] = useState<string>()
  async function commit() {
    setPending(false)
    setError(await onCommit())
  }
  return <span className="mansur-academy-action">
    <button className="bl-btn" type="button" disabled={disabled || pending} onClick={()=>{
      setError(undefined)
      if (immediate) void commit()
      else setPending(true)
    }}>{label}</button>
    {pending && <span role="group" aria-label={label}>
      <button className="bl-btn" type="button" disabled={disabled} onClick={()=>void commit()}>{confirm}</button>
      <button className="bl-btn" type="button" onClick={()=>setPending(false)}>{back}</button>
    </span>}
    {error && <span role="alert">{error}</span>}
  </span>
}

function MaterialLesson({load,locale}:{load:()=>Promise<LearningModule | undefined>;locale:Locale}) {
  const [module,setModule]=useState<LearningModule>()
  const [failed,setFailed]=useState(false)
  return module ? <LessonContent module={module} locale={locale}/> :
    <><button className="bl-btn" type="button" onClick={()=>void load().then(setModule,()=>setFailed(true))}>{learningCopy[locale].fullLesson}</button>
      {failed && <p role="alert">{tLoadError[locale]}</p>}</>
}
const tLoadError={ru:'Не удалось прочитать учебный модуль.',kk:'Оқу модулін ашу мүмкін болмады.'}

export function AcademyPanel({ client, locale, onClose }: { client: Client; locale: Locale; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const t = copy[locale]
  const u = academyStatus[locale]
  const p = programFields[locale]
  const m = materialFields[locale]
  const [view, setView] = useState<AcademyView>()
  const [selected, setSelected] = useState('')
  const [programId, setProgramId] = useState('')
  const [content, setContent] = useState<ProgramContent>(blankProgram)
  const [practices, setPractices] = useState(() => json([exercise('ru'), exercise('kk')]))
  const [examCases, setExamCases] = useState(() => json((['ru', 'kk'] as const).flatMap((language) => caseKinds.map((kind) => exercise(language, kind)))))
  const [material, setMaterial] = useState<MaterialInput>(defaultMaterial)
  const [previous, setPrevious] = useState('')
  const [chosen, setChosen] = useState<string[]>([])
  const [task, setTask] = useState('')
  const [excerpt, setExcerpt] = useState(1)
  const [deadline, setDeadline] = useState(() => localDate(30))
  const [days, setDays] = useState(30)
  const [programBudget, setProgramBudget] = useState(0)
  const [amount, setAmount] = useState(0)
  const [phase, setPhase] = useState<AcademyPhase>('training')
  const [model, setModel] = useState<string>(MOCK_MODEL)
  const [practice, setPractice] = useState(0)
  const [corpus, setCorpus] = useState('')
  const [reviewOf, setReviewOf] = useState('')
  const [input, setInput] = useState('')
  const [reason, setReason] = useState('')
  const [cloud, setCloud] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const active = Boolean(view?.runs.some(({ state }) => state === 'running'))
  const agent = view?.agents.find(({ id }) => id === selected)
  const programs = view?.programs.filter((program) => program.agent.id === selected && program.agent.version === agent?.version) ?? []
  const program = programs.find(({ id }) => id === programId)
  const reviewing = phase === 'review'
  const examining = phase === 'exam' || phase === 'reassessment'
  const authoring = phase === 'corpus'
  const actualModel = reviewing || authoring && model !== MOCK_MODEL ? view?.reviewerModel ?? MOCK_MODEL : model
  const needsCloud = actualModel !== MOCK_MODEL
  const authorUnavailable = authoring && model!==MOCK_MODEL && actualModel===MOCK_MODEL
  const when = (value: number) => new Date(value).toLocaleString(locale === 'kk' ? 'kk-KZ' : 'ru-RU')
  const stateName = (value: string) => states[locale][value] ?? u.actions[phases.indexOf(value as AcademyPhase)] ?? value
  const money = ({ spent, held }: AgentCost) => `${t.spent} ${(spent / 1e9).toFixed(9)} USD · ${t.reserved} ${(held / 1e9).toFixed(9)} USD`

  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let visible = true
    let pending = false
    async function load() {
      if (pending) return
      pending = true
      try {
        const current = await client.view()
        if (visible) setView(current)
      } catch (error) {
        if (visible) setProblem(errors[locale][error instanceof ApiError ? error.code : 'connection_lost'])
      } finally { pending = false }
    }
    void load()
    const interval = window.setInterval(() => { void load() }, active ? 1300 : 12_000)
    return () => { visible = false; window.clearInterval(interval) }
  }, [client, locale, active])

  async function send(command: () => Record<string, unknown>, selectProgram = false, selectCorpus = false) {
    setBusy(true)
    setProblem('')
    setNotice('')
    try {
      const result = await client.manage({ ...command(), confirmed: true })
      if (selectProgram) setProgramId(result.id)
      if (selectCorpus) setCorpus(result.id)
      setView(await client.view())
      setNotice(t.saved)
      setCloud(false)
    } catch (error) {
      return error instanceof SyntaxError ? t.badJson : error instanceof ApiError && error.academyReason
        ? u.blocked[error.academyReason] : errors[locale][error instanceof ApiError ? error.code : 'connection_lost']
    } finally { setBusy(false) }
  }

  const action = (label: string, command: () => Record<string, unknown>, unavailable = false, selectProgram = false, interrupt = false, selectCorpus = false) =>
    <AcademyAction key={label + (program?.id ?? '') + selected} label={label} confirm={u.confirm} back={u.cancelConfirm} disabled={busy || unavailable} immediate={interrupt}
      onCommit={() => send(command, selectProgram, selectCorpus)} />
  const renderChecks = (checks: AcademyCheck[]) => <ul>{checks.map(({kind,value,passed},index) =>
    <li key={index}>{stateName(kind)}{value === undefined ? '' : ' · ' + value} · {passed ? t.passed : t.failed}</li>)}</ul>
  const addr = { agent: agent?.id, version: agent?.version }
  const config = () => ({ ...addr, deadline, renewalDays: days, budgetCents: programBudget,
    materials: view?.library.filter((item) => chosen.includes(materialKey(item))).map(({ id, version }) => ({ id, version })) })
  const ref = { program: program?.id }
  const attached = program ? view?.attachments[program.id] ?? [] : []
  const selectedProgress = program && view?.progress[program.id]?.find((entry)=>entry.model===model)
  const programOK = program?.state === 'approved'
  const materialOK = attached.length > 0 && attached.every((item)=>item.status==='verified' && Date.parse(item.validUntil)+86_400_000>(view?.asOf ?? 0))
  const exercisesDone = selectedProgress?.exercises.length ?? 0
  const preparation = program ? Math.floor(100 * (Number(programOK) + Number(materialOK) + Number(selectedProgress?.study === true) + exercisesDone) / (3 + program.exercises.length)) : 0
  const ready = Boolean(program && selectedProgress?.ready && preparation===100)
  const problemRun = view?.runs.find((entry)=>entry.program===program?.id && entry.model===model)
  const missingChecks = problemRun?.result?.steps?.flatMap((step)=>step.checks.filter((check)=>!check.passed)) ??
    problemRun?.result?.checks?.filter((check)=>!check.passed) ?? []
  const selectedExam = view?.runs.find((entry)=>entry.program===program?.id && entry.model===model && (entry.phase==='exam' || entry.phase==='reassessment'))
  const next = !materialOK ? u.reading : !programOK ? u.approval : !selectedProgress?.study ? u.study :
    exercisesDone !== program?.exercises.length ? u.exercises : !ready ? u.readiness :
    selectedExam?.result?.passed || selectedExam?.result?.technicalPassed ? u.progressReady : u.examination

  return <dialog ref={dialog} className="mansur-model-panel mansur-agent-panel mansur-academy-panel" aria-labelledby="academy-title"
    onCancel={(event) => { event.preventDefault(); onClose() }}>
    <header className="bl-head"><h2 className="bl-title" id="academy-title">Agent Academy</h2><button type="button" className="bl-btn" onClick={onClose}>{t.close}</button></header>
    <div className="mansur-model-content">{!view ? <p role="status">{problem || t.wait}</p> : <>
      <p>{t.settings}</p>
      {view.agents.some(({ state }) => state === 'isolated') && <p role="alert">{t.incidentNotice}</p>}
      {view.halted && <p role="status">{t.halted}</p>}
      {problem && <p role="alert">{problem}</p>}
      {notice && <p role="status">{notice}</p>}
      <label>{t.agent}<select aria-label={t.agent} value={selected} onChange={(event) => { setSelected(event.target.value); setProgramId('') }}>
        <option value="">{t.select}</option>{view.agents.map(({ id, name, version }) => <option key={id} value={id}>{name} v{version}</option>)}
      </select></label>
      <details><summary>{t.material}</summary><fieldset><legend>{t.materialEditor}</legend>
        <label>{t.amendment}<select value={previous} onChange={(event) => {
          setPrevious(event.target.value)
          const item = view.library.find((entry) => materialKey(entry) === event.target.value)
          if (item) {
            const { title, source, edition, published, validUntil, specialization, category, cloud, text } = item
            setMaterial({ title, source, edition, published, validUntil, specialization, category, cloud, text })
          } else setMaterial(defaultMaterial())
        }}><option value="">{t.newMaterial}</option>{view.library.map((item) =>
          <option key={materialKey(item)} value={materialKey(item)}>{item.title} v{item.version}</option>)}</select></label>
        {(['title', 'source', 'edition', 'published', 'validUntil', 'specialization', 'text'] as const).map((key) =>
          <label key={key}>{m[key]}{key === 'text' ? <textarea rows={4} value={material.text} onChange={(event) => setMaterial({ ...material, text: event.target.value })} />
            : <input type={key === 'published' || key === 'validUntil' ? 'date' : 'text'} value={material[key]}
              onChange={(event) => setMaterial({ ...material, [key]: event.target.value })} />}</label>)}
        <label>{m.category}<select value={material.category} onChange={(event) => setMaterial({ ...material, category: event.target.value as MaterialInput['category'] })}>
          {(['synthetic', 'public', 'owner'] as const).map((key) => <option key={key} value={key}>{m[key]}</option>)}
        </select></label>
        <label className="mansur-check"><input type="checkbox" checked={material.cloud}
          onChange={(event) => setMaterial({ ...material, cloud: event.target.checked })} />{t.transfer}</label>
        {action(t.saveMaterial, () => { const prior = view.library.find((item) => materialKey(item) === previous)
          return { action: 'material', material, previous: prior ? { id: prior.id, version: prior.version } : null }
        })}
        <details><summary>{t.import}</summary>
          <label>{t.task}<input value={task} onChange={(event) => setTask(event.target.value)} /></label>
          <label>{t.excerpt}<input type="number" min={1} value={excerpt} onChange={(event) => setExcerpt(Number(event.target.value))} /></label>
          {action(t.proposeMaterial, () => ({ action: 'research_material', task, evidence: excerpt, edition: material.edition,
            published: material.published, validUntil: material.validUntil, specialization: material.specialization, cloud: material.cloud }), !task)}
        </details>
        {view.library.map((item) => <details key={materialKey(item)}><summary>{item.title} · v{item.version} · {stateName(item.status)}</summary>
          <p>{item.category === 'public' ? <a href={item.source} target="_blank" rel="noreferrer">{item.source}</a> : item.source} · {item.edition} · {item.published} — {item.validUntil}</p>
          <p>{item.origin} · {m[item.category]} · {item.specialization}{item.cloud && ' · ' + t.transfer}</p><pre>{item.text}</pre>
          {item.hasLesson && <MaterialLesson locale={locale} load={async ()=>(await client.material(item.id,item.version)).lesson}/>}
          {item.status === 'proposed' && action(t.verify, () => ({ action: 'verify_material', id: item.id, version: item.version }))}
          {item.status !== 'revoked' && action(t.revokeMaterial, () => ({ action: 'revoke_material', id: item.id, version: item.version }))}
        </details>)}
      </fieldset></details>
      <details><summary>{t.editor}</summary><fieldset><legend>{t.program}</legend>
        <label>{p.title}<input value={content.title} onChange={(event) => setContent({ ...content, title: event.target.value })} /></label>
        {fields.map((key) => <label key={key}>{p[key]}<textarea rows={2} value={content[key].join('\n')}
          onChange={(event) => setContent({ ...content, [key]: event.target.value.split('\n') })} /></label>)}
        <label>{p.exercises}<textarea rows={6} value={practices} onChange={(event) => setPractices(event.target.value)} /></label>
        <fieldset><legend>{t.selectMaterial}</legend>{view.library.filter(({ status }) => status === 'verified').map((item) =>
          <label className="mansur-check" key={materialKey(item)}><input type="checkbox" checked={chosen.includes(materialKey(item))}
            onChange={(event) => setChosen(event.target.checked ? [...chosen, materialKey(item)] : chosen.filter((key) => key !== materialKey(item)))} />
            {item.title} v{item.version}</label>)}</fieldset>
        <label>{t.deadline}<input type="date" value={deadline} onChange={(event) => setDeadline(event.target.value)} /></label>
        <label>{t.days}<input type="number" min={1} max={365} value={days} onChange={(event) => setDays(Number(event.target.value))} /></label>
        <label>{t.budget}<input type="number" min={0} value={programBudget} onChange={(event) => setProgramBudget(Number(event.target.value))} /></label>
        {action(t.create, () => ({ action: 'program', ...config(), content: { ...content,
          ...Object.fromEntries(fields.map((key) => [key, content[key].map((line) => line.trim()).filter(Boolean)])),
          exercises: JSON.parse(practices) as unknown } }), !agent, true)}
        {action(t.plan, () => ({ action: 'plan', ...config(), sources: content.sources.map((line) => line.trim()).filter(Boolean) }), !agent, true)}
        {action(u.suggest, () => ({ action: 'suggest_program', ...config() }), !agent, true)}
        {/tender agent/iu.test(agent?.name ?? '') && action(t.tender, () => ({ action: 'tender', ...config() }), !agent, true)}
      </fieldset></details>
      <label>{t.program}<select value={programId} onChange={(event) => { setProgramId(event.target.value); setCorpus(''); setReviewOf(''); setPractice(0) }}>
        <option value="">{t.select}</option>{programs.map(({ id, title, version, state }) => <option key={id} value={id}>{title} v{version} · {stateName(state)}</option>)}
      </select></label>
      {program && <>
        <section aria-label={u.progress}>
          <h3>{u.progress}</h3><p>{model===MOCK_MODEL ? u.technical : u.professional} · {model} · {preparation}%</p>
          <progress value={preparation} max={100} aria-label={u.progress} />
          <ul>{[[u.approval,programOK],[u.reading,materialOK],[u.study,Boolean(selectedProgress?.study)],
            [u.exercises + ' ' + exercisesDone + '/' + program.exercises.length,exercisesDone===program.exercises.length && exercisesDone>0]].map(([label,done])=>
            <li key={String(label)}>{label} · {done ? u.done : u.waiting}</li>)}</ul>
          {problemRun?.error && <p role="status">{problemRun.result?.blocked ? u.blocked[problemRun.result.blocked] : errors[locale][problemRun.error]}</p>}
          {missingChecks.length>0 && <details><summary>{model===MOCK_MODEL ? u.mockCriteria : t.failed} · {missingChecks.length}</summary>
            {renderChecks(missingChecks)}</details>}
          <p>{u.waiting} · {next}</p>
          {selectedExam?.result?.passed && <p>{u.grantReady}</p>}
          {selectedExam?.result?.technicalPassed && <p>{u.mockExam}</p>}
        </section>
        <details><summary>{program.title} v{program.version} · {stateName(program.state)}</summary>
          <p>{t.deadline} {program.deadline} · {t.budget} {program.budgetCents} · {t.days} {program.renewalDays}</p>
          <dl>{fields.map((key) => <div key={key}><dt>{p[key]}</dt><dd>{program[key].join(' · ') || '—'}</dd></div>)}</dl>
          <h3>{u.attachments}</h3>
          {attached.length ? <ul>{attached.map((item)=><li key={materialKey(item)}>{item.title} v{item.version} · {stateName(item.status)} · {item.edition} · {item.validUntil}{item.cloud && ' · '+t.transfer}</li>)}</ul>
            : <p>{u.noAttachment}</p>}
          <h3>{u.suggestions}</h3>
          {view.suggestions[program.id]?.map((item)=><p key={materialKey(item)}>{item.title} v{item.version} · {stateName(item.status)}</p>)}
          {action(u.suggestReading,()=>({action:'suggest_material',...ref}), !program.modules.length)}
          <fieldset><legend>{t.selectMaterial}</legend>{view.library.filter(({status})=>status==='verified').map((item)=>
            <label key={materialKey(item)} className="mansur-check"><input type="checkbox" checked={chosen.includes(materialKey(item))}
              onChange={(event)=>setChosen(event.target.checked ? [...chosen,materialKey(item)] : chosen.filter((key)=>key!==materialKey(item)))} />
              {item.title} v{item.version}</label>)}
          {action(u.attach,()=>({action:'attach_materials',...ref,materials:config().materials}), !chosen.length, true)}</fieldset>
          {program.state === 'draft' && action(t.approve, () => ({ action: 'approve_program', ...ref }))}
          {program.state === 'approved' && <>
            <label>{t.corpusEditor}<textarea rows={7} value={examCases} onChange={(event) => setExamCases(event.target.value)} /></label>
            {action(t.freeze, () => ({ action: 'freeze_corpus', ...ref, cases: JSON.parse(examCases) as unknown }))}
            {ready ? <p>{t.ready} · {model}</p> : action(t.readiness, () => ({ action: 'ready', ...ref,model }))}
          </>}
        </details>
        <fieldset><legend>{t.start}</legend>
          <label>{t.phase}<select aria-label={t.phase} value={phase} onChange={(event) => { setPhase(event.target.value as AcademyPhase); setCloud(false) }}>
            {phases.map((kind, index) => <option key={kind} value={kind}>{u.actions[index]}</option>)}
          </select></label>
          {!reviewing && <label>{t.model}<select value={model} onChange={(event) => { setModel(event.target.value); setCloud(false) }}>
            {view.models.map(({ id, available }) => <option key={id} value={id} disabled={!available}>{id}</option>)}
          </select></label>}
          {authoring && <p>{u.corpusNotice}</p>}
          {authorUnavailable && <p role="alert">{u.blocked.reviewer_required}</p>}
          {(reviewing || examining || phase === 'production' || authoring) && <p>{t.reviewer} · {(examining || authoring) && model === MOCK_MODEL ? MOCK_MODEL : view.reviewerModel}</p>}
          {phase === 'practice' && <label>{t.exercise}<select value={practice} onChange={(event) => setPractice(Number(event.target.value))}>
            {program.exercises.map(({ locale: language, prompt }, index) => <option key={index} value={index}>{language.toUpperCase()} · {prompt}</option>)}
          </select></label>}
          {examining && <label>{t.corpus}<select aria-label={t.corpus} value={corpus} onChange={(event) => setCorpus(event.target.value)}>
            <option value="">{t.select}</option>{view.corpora.filter((item) => item.program === program.id && (model===MOCK_MODEL || !item.technical)).map(({ id, version, cases, createdAt, technical }) =>
              <option key={id} value={id}>v{version} · {cases} · {when(createdAt)}{technical && ' · Mock'}</option>)}
          </select></label>}
          {reviewing && <label>{t.reviewOf}<select value={reviewOf} onChange={(event) => setReviewOf(event.target.value)}>
            <option value="">{t.select}</option>{view.runs.filter((run) => run.program === program.id && run.phase === 'practice' && run.state === 'completed')
              .map(({ id, when: time, exercise }) => <option key={id} value={id}>{when(time)} · {(exercise ?? 0) + 1}</option>)}
          </select></label>}
          {phase === 'production' && <label>{t.input}<textarea rows={4} maxLength={2400} value={input} onChange={(event) => setInput(event.target.value)} /></label>}
          <label>{t.amount}<input type="number" min={0} value={amount} onChange={(event) => setAmount(Number(event.target.value))} /></label>
          <label className="mansur-check"><input type="checkbox" checked={cloud} onChange={(event) => setCloud(event.target.checked)} />{t.consent}</label>
          {action(t.start, () => ({ action: 'run', id: crypto.randomUUID(), ...ref, phase, model: actualModel, locale,
            budgetCents: needsCloud ? amount : 0, cloud: needsCloud && cloud,
            exercise: phase === 'practice' ? practice : null, corpus: examining ? corpus : null,
            reviewOf: reviewing ? reviewOf : null, input: phase === 'production' ? input : null }),
          active || view.halted || authorUnavailable || needsCloud && !cloud || examining && !corpus || reviewing && !reviewOf)}
        </fieldset>
      </>}
      <details open={active || undefined}><summary>{t.results}</summary>{view.runs.map((run) => <details key={run.id} open={run.state === 'running' || undefined}>
        <summary>{stateName(run.phase)} · {stateName(run.state)} · {run.model} · {when(run.when)}</summary>
        <p>{money(run.cost)} · v{run.agent.version}</p>
        {run.state === 'running' && action(t.cancel, () => ({ action: 'cancel', run: run.id }), false, false, true)}
        {run.error && <p role="alert">{run.result?.blocked ? u.blocked[run.result.blocked] : errors[locale][run.error]}</p>}
        {run.result?.technical && <p>{run.result.technicalPassed && (run.phase==='exam' || run.phase==='reassessment') ? u.mockExam : u.mockResult}</p>}
        {run.result?.checks && <>{run.result.technical && <p>{u.mockCriteria}</p>}{renderChecks(run.result.checks)}</>}
        {run.result?.steps?.map((step,index)=><details key={index}><summary>{step.exercise===undefined ? u.study : t.exercise+' '+(step.exercise+1)} · {step.technical ? u.technical : step.passed ? t.passed : t.failed}</summary>
          <p className="mansur-academy-text">{step.answer}</p><p>{step.limitations}</p>{step.technical && <p>{u.mockCriteria}</p>}{renderChecks(step.checks)}</details>)}
        {run.result?.draftCases && <details><summary>{u.key}</summary><pre>{json(run.result.draftCases)}</pre>
          {view.events.some((event)=>event.reference===run.id && event.detail==='draft_approved') ? <p>{u.corpusReady}</p>
            : action(u.approveCorpus,()=>({action:'approve_corpus',program:run.program,draft:run.id}),run.program!==programId,false,false,true)}</details>}
        {run.result?.scores && <p>{t.scores} · {run.result.scores.ru}% / {run.result.scores.kk}% · {run.result.passed ? t.passed : t.failed}</p>}
        {!run.result?.technical && run.result?.findings && <ul>{run.result.findings.map(({ locale: language, kind, passed, issues }, index) =>
          <li key={language + kind + index}>{language.toUpperCase()} · {stateName(kind)} · {passed ? t.passed : t.failed} · {issues.map(stateName).join(', ')}</li>)}</ul>}
        {run.result?.operational && <p>{t.checks} · {Object.values(run.result.operational).filter(Boolean).length}/{Object.keys(run.result.operational).length}</p>}
        {run.result?.answer && <p className="mansur-academy-text">{run.result.answer}</p>}
        {run.result?.limitations && <p>{run.result.limitations}</p>}
        {run.result?.reviewer && <p>{run.result.reviewer.model} · {run.result.reviewer.feedback}</p>}
        {run.result?.draft && <button className="bl-btn" type="button" onClick={() => { const draft = run.result?.draft
          if (draft) { setContent(draft); setPractices(json(draft.exercises)) }
        }}>{t.draft}</button>}
      </details>)}</details>
      <details><summary>{t.grants}</summary><fieldset><legend>{t.grants}</legend>
        <p>{t.scope}</p>
        <label>{t.days}<input type="number" min={1} max={365} value={days} onChange={(event) => setDays(Number(event.target.value))} /></label>
        <label>{t.amount}<input type="number" min={1} value={amount} onChange={(event) => setAmount(Number(event.target.value))} /></label>
        <label className="mansur-check"><input type="checkbox" checked={cloud} onChange={(event) => setCloud(event.target.checked)} />{t.consent}</label>
        {view.runs.filter((run) => run.program === programId && (run.phase === 'exam' || run.phase === 'reassessment') && run.result?.passed)
          .map((run) => <p key={run.id}>{run.model} · {when(run.when)} · {money(run.cost)} {' '}
            {action(t.issue, () => ({ action: 'grant', exam: run.id, days, budgetCents: amount, cloud }), !cloud)}</p>)}
        {view.grants.map((grant) => <p key={grant.id}>{view.agents.find(({ id }) => id === grant.agent.id)?.name} v{grant.agent.version} ·
          {' '}{grant.model} · {stateName(grant.state)} · {when(grant.expiresAt)} · {grant.budgetCents} ¢ USD</p>)}
        <label>{t.reason}<input maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        {(['revoke', 'retrain', 'incident'] as const).map((kind) =>
          <span key={kind}>{action(t[kind], () => ({ action: kind, ...addr, reason }), !agent || !reason.trim())} </span>)}
      </fieldset></details>
      <details><summary>{t.totals}</summary><ul>{phases.filter((kind)=>kind!=='training').map((kind) => <li key={kind}>{stateName(kind)} · {money(view.totals[kind])}</li>)}</ul></details>
      <details><summary>{t.events}</summary><ul>{view.events.map(({ at, kind, agent, version, reference, detail }, index) =>
        <li key={reference + index}>{when(at)} · {stateName(kind)} · {view.agents.find(({ id }) => id === agent)?.name} {version && 'v' + version} {detail}</li>)}</ul></details>
    </>}</div>
  </dialog>
}
