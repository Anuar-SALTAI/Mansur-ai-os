import { useEffect, useRef, useState } from 'react'
import type { AccountabilityView, Issue, OfficeState, Proposal, ProposalState, ReportPreferences, Totals } from '../../shared/accountability'
import type { AgentCost } from '../../shared/agents'
import type { Locale } from '../../shared/protocol'
import { ApiError, type conversationApi } from '../api'
import { errors } from '../i18n'

type Client = ReturnType<typeof conversationApi>['accountability']
const copy = {
  ru: {
    title:'Ответственность агентов', close:'Закрыть', loading:'Загрузка…', range:'Показатели за 30 дней',
    agent:'Агенты', quality:'Проверенные критерии', unknown:'Недостаточно данных', result:'По моделям', reviewer:'Проверки REVIEWER',
    technical:'Технических', accepted:'Принято', rejected:'Отклонено', insufficient:'Неполных', blocked:'Пресечённые попытки доступа', errors:'Повторяющиеся проблемы',
    spent:'Расход', reserved:'Резерв', restricted:'Изолирован до решения владельца', incident:'Журнал инцидентов', issue:'Причина',
    severity:{information:'информация',warning:'предупреждение',critical:'критический'},
    resolve:'Закрыть инцидент', resolved:'Закрыт', resolveNote:'Закрытие инцидента сохраняет паузу. Возобновление требует решения по подготовке и допуску.',
    proposals:'Предложения MANSUR', verified:'Проверены версия, структура и допустимая область изменения.', verification:'Проверить', approve:'Утвердить',
    apply:'Применить', reject:'Отклонить', rollback:'Откатить', confirm:'Подтвердить', back:'Назад', decision:'История решений',
    before:'Было', after:'Предлагается', sample:'Наблюдение до и после', scope:'Та же модель и исходное задание',
    office:'Поток событий для Agent Office', report:'Периодические отчёты', daily:'Ежедневно', weekly:'Еженедельно', hour:'Местный час',
    weekday:'День недели', weekdays:['Воскресенье','Понедельник','Вторник','Среда','Четверг','Пятница','Суббота'],
    telegram:'Разрешаю отправлять краткие сводки в подтверждённый Telegram', reportHint:'Сводки используют локальные данные. Аварийная остановка приостанавливает рассылку.',
    save:'Сохранить расписание', reportKind:{daily:'Ежедневный отчёт',weekly:'Еженедельный отчёт'}, reports:'Сохранённые отчёты',
    tokens:'Входные / выходные токены', metered:'Учтённые операции', empty:'Записей пока нет', activity:'Действия',
    counts:{completed:'Завершено',failed:'Ошибок',running:'В работе',stopped:'Остановлено',blocked:'Заблокировано'},
  },
  kk: {
    title:'Агенттердің жауапкершілігі', close:'Жабу', loading:'Жүктелуде…', range:'30 күннің көрсеткіштері',
    agent:'Агенттер', quality:'Тексерілген өлшемдер', unknown:'Дерек жеткіліксіз', result:'Модельдер бойынша', reviewer:'REVIEWER тексерістері',
    technical:'Техникалық', accepted:'Қабылданды', rejected:'Қабылданбады', insufficient:'Толық емес', blocked:'Бұғатталған қол жеткізу әрекеттері', errors:'Қайталанатын мәселелер',
    spent:'Шығын', reserved:'Резерв', restricted:'Иесі шешім қабылдағанша оқшауланған', incident:'Оқиғалар журналы', issue:'Себеп',
    severity:{information:'ақпарат',warning:'ескерту',critical:'күрделі'},
    resolve:'Оқиғаны жабу', resolved:'Жабылды', resolveNote:'Оқиға жабылғанда, жұмыс тоқтаған күйінде қалады. Жалғастыру үшін даярлық пен рұқсат туралы шешім қажет.',
    proposals:'MANSUR ұсыныстары', verified:'Нұсқа, құрылым және өзгерістің рұқсат етілген шегі тексерілді.', verification:'Тексеру', approve:'Бекіту',
    apply:'Қолдану', reject:'Қабылдамау', rollback:'Кері қайтару', confirm:'Растау', back:'Артқа', decision:'Шешімдер тарихы',
    before:'Бұрын', after:'Ұсыныс', sample:'Алдыңғы және кейінгі бақылау', scope:'Сол модель және бастапқы тапсырма',
    office:'Agent Office оқиғалар ағыны', report:'Мерзімді есептер', daily:'Күн сайын', weekly:'Апта сайын', hour:'Жергілікті сағат',
    weekday:'Апта күні', weekdays:['Жексенбі','Дүйсенбі','Сейсенбі','Сәрсенбі','Бейсенбі','Жұма','Сенбі'],
    telegram:'Расталған Telegram чатына қысқа есеп жіберуге рұқсат беремін', reportHint:'Есептер жергілікті деректерді пайдаланады. Апаттық тоқтату хабар таратуды кідіртеді.',
    save:'Кестені сақтау', reportKind:{daily:'Күндік есеп',weekly:'Апталық есеп'}, reports:'Сақталған есептер',
    tokens:'Кіріс / шығыс токендері', metered:'Есептелген операциялар', empty:'Жазба әзірге жоқ', activity:'Әрекеттер',
    counts:{completed:'Аяқталды',failed:'Қате',running:'Орындалуда',stopped:'Тоқтатылды',blocked:'Бұғатталды'},
  },
} as const
const issueText: Record<Locale,Record<Issue,string>> = {
  ru: { rights_blocked:'Операция отклонена проверкой полномочий',budget_blocked:'Операция остановлена финансовой проверкой',
    provider_failure:'Ошибка провайдера или истечение времени',interrupted:'Работа прервана',task_failed:'Задача завершилась ошибкой',
    unsupported_result:'Не хватило подтверждений результата',incorrect_calculation:'Проверка обнаружила ошибку расчёта',
    criterion_failed:'Критерий качества не пройден',security_violation:'Подтверждённое критическое нарушение' },
  kk: { rights_blocked:'Өкілеттікті тексеру операцияға рұқсат бермеді',budget_blocked:'Қаржы тексерісі операцияны тоқтатты',
    provider_failure:'Провайдер қатесі немесе уақыт шегінен асу',interrupted:'Жұмыс үзілді',task_failed:'Тапсырма қатемен аяқталды',
    unsupported_result:'Нәтижені растау үшін дәлел жеткіліксіз',incorrect_calculation:'Тексеру есептеу қатесін тапты',
    criterion_failed:'Сапа өлшемі орындалмады',security_violation:'Расталған күрделі бұзушылық' },
}
const officeText: Record<Locale,Record<OfficeState,string>> = {
  ru:{waiting:'ожидание',working:'выполнение',researching:'исследование',training:'обучение',checking:'проверка',
    meeting:'совместное уточнение',completed:'завершение',error:'ошибка',stopped:'остановка'},
  kk:{waiting:'күту',working:'орындау',researching:'зерттеу',training:'даярлық',checking:'тексеру',
    meeting:'бірлесіп нақтылау',completed:'аяқтау',error:'қате',stopped:'тоқтату'},
}
const kinds: Record<Locale,Record<Proposal['kind'],string>> = {
  ru:{instructions:'Дополнить инструкции агента',curriculum:'Дополнить критерии подготовки',workflow:'Уточнить порядок REVIEWER',retrain:'Назначить дополнительную подготовку'},
  kk:{instructions:'Агент нұсқауларын толықтыру',curriculum:'Даярлық өлшемдерін толықтыру',workflow:'REVIEWER тәртібін нақтылау',retrain:'Қосымша даярлық тағайындау'},
}
const states: Record<Locale,Record<ProposalState,string>> = {
  ru:{proposed:'предложено',verified:'проверено',approved:'утверждено',applied:'применено',rejected:'отклонено',rolled_back:'отменено откатом'},
  kk:{proposed:'ұсынылды',verified:'тексерілді',approved:'бекітілді',applied:'қолданылды',rejected:'қабылданбады',rolled_back:'кері қайтарылды'},
}
const profileText: Record<Locale,Record<string,string>> = {
  ru:{standard:'Стандартная проверка',evidence:'Сверка выводов с доказательствами',uncertainty:'Разделение фактов, разногласий и пробелов',arithmetic:'Сверка единиц, периодов и операндов'},
  kk:{standard:'Қалыпты тексеру',evidence:'Тұжырымды дәлелмен салыстыру',uncertainty:'Фактілерді, қайшылықтарды және жетіспейтін деректерді бөлу',arithmetic:'Өлшем бірліктерін, кезеңдер мен операндтарды тексеру'},
}
const supported = {
  proposed:['verify','reject'], verified:['approve','reject'], approved:['apply','reject'], applied:['rollback'], rejected:[],rolled_back:[],
} as const
const initialSchedule: ReportPreferences = {daily:false,weekly:false,hour:8,weekday:1,locale:'ru',telegram:false}
type ManageAction = 'verify'|'approve'|'apply'|'reject'|'rollback'|'resolve'

export function AccountabilityPanel({locale,client,onClose}: {locale:Locale;client:Client;onClose:()=>void}) {
  const t = copy[locale]
  const dialog = useRef<HTMLDialogElement>(null)
  const [view,setView] = useState<AccountabilityView>()
  const [settings,setSettings] = useState<ReportPreferences>(initialSchedule)
  const [pending,setPending] = useState<string>()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [selected,setSelected] = useState('')
  const [filter,setFilter] = useState(false)
  const displayDate = (at:number) => new Date(at).toLocaleString(locale==='kk' ? 'kk-KZ' : 'ru-RU')
  const displayCoins = (value:number) => (value/1e9).toLocaleString(locale==='kk' ? 'kk-KZ' : 'ru-RU',{maximumFractionDigits:9})
  const cost = ({spent,held}:AgentCost) => `${t.spent} ${displayCoins(spent)} USD · ${t.reserved} ${displayCoins(held)} USD`
  const summary = (count:Totals) => (Object.keys(t.counts) as (keyof Totals)[]).map((key)=>`${t.counts[key]} ${count[key]}`).join(' · ')
  const name = (id:string) => view?.agents.find((agent)=>agent.id===id)?.name ?? id
  const actionName: Record<ManageAction,string> = {verify:t.verification,approve:t.approve,apply:t.apply,reject:t.reject,rollback:t.rollback,resolve:t.resolve}
  const describe = (problem:unknown) => errors[locale][problem instanceof ApiError ? problem.code : 'connection_lost']

  useEffect(()=>{ dialog.current?.showModal() },[])
  useEffect(()=>{
    let alive = true
    let fetching = false
    let first = true
    const refresh = async()=>{
      if (fetching) return
      fetching = true
      try {
        const data = await client.view()
        if (!alive) return
        setView(data)
        if (first) {
          const { zone:_zone,...prefs } = data.schedule
          setSettings(prefs)
          first = false
        }
      } catch (problem) { if (alive) setError(errors[locale][problem instanceof ApiError ? problem.code : 'connection_lost']) }
      finally { fetching = false }
    }
    void refresh()
    const timer = window.setInterval(()=>void refresh(),8000)
    return ()=>{ alive=false; window.clearInterval(timer) }
  },[client,locale])

  async function commit(body:Record<string,unknown>) {
    setError('')
    setBusy(true)
    try { setView(await client.manage({...body,confirmed:true})); setPending(undefined) }
    catch (problem) { setError(describe(problem)) }
    finally { setBusy(false) }
  }
  const confirmed = (key:string,label:string,body:()=>Record<string,unknown>) =>
    <span className="mansur-academy-action" key={key}>
      {pending!==key ? <button type="button" className="bl-btn" disabled={busy} onClick={()=>setPending(key)}>{label}</button> :
        <span role="group" aria-label={label}>
          <button type="button" className="bl-btn" disabled={busy} onClick={()=>void commit(body())}>{t.confirm}</button>
          <button type="button" className="bl-btn" disabled={busy} onClick={()=>setPending(undefined)}>{t.back}</button>
        </span>}
    </span>
  const inScope = (id:string)=>!selected || id===selected
  const presentation = (proposal:Proposal, value?:string) => {
    if (proposal.kind!=='workflow' || !value) return value
    const profile = value.startsWith('{') ? (JSON.parse(value) as {profile:string}).profile : value
    return profileText[locale][profile] ?? profile
  }

  return <dialog ref={dialog} className="mansur-model-panel mansur-agent-panel" aria-labelledby="accountability-title" onClose={onClose}>
    <header className="bl-head"><h2 className="bl-title" id="accountability-title">{t.title}</h2>
      <button className="bl-btn" type="button" onClick={()=>dialog.current?.close()}>{t.close}</button></header>
    <div className="mansur-model-content">
      {error && <p role="alert" className="mansur-error">{error}</p>}
      {!view ? <p role="status">{t.loading}</p> : <>
        <section aria-label={t.agent}>
          <h3>{t.range}</h3>
          <label>{t.agent} <select aria-label={t.agent} value={selected} onChange={(event)=>setSelected(event.target.value)}>
            <option value="">{locale==='ru' ? 'Все агенты' : 'Барлық агенттер'}</option>
            {view.agents.map((agent)=><option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select></label>
          {view.agents.filter((agent)=>inScope(agent.id)).map((agent)=><details key={agent.id}>
            <summary>{agent.name} v{agent.version} · {officeText[locale][agent.office]} · {cost(agent.cost)}</summary>
            {agent.restricted && <p role="status">{t.restricted}</p>}
            <p>{summary(agent.totals)}</p>
            <p>{t.quality} · {agent.quality ? agent.quality.passed+'/'+agent.quality.checked : t.unknown}</p>
            <p>{t.reviewer} · {agent.review.checks ? `${agent.review.checks} · ${t.accepted} ${agent.review.accepted} · ${t.rejected} ${agent.review.rejected} · ${t.insufficient} ${agent.review.insufficient}` : t.unknown}{agent.review.technical>0 && ` · ${t.technical} ${agent.review.technical}`}</p>
            <p>{t.blocked} · {agent.blockedAttempts}</p>
            {Object.entries(agent.errors).some(([,amount])=>amount>=2) && <><h4>{t.errors}</h4><ul>{Object.entries(agent.errors).filter(([,amount])=>amount>=2)
              .map(([issue,amount])=><li key={issue}>{issueText[locale][issue as Issue]} · {amount}</li>)}</ul></>}
            <details><summary>{t.result}</summary>{agent.models.length ? agent.models.map((model)=><article key={model.model}>
              <strong>{model.model}</strong><p>{summary(model)} · {cost(model)}</p>
              <p>{t.metered} {model.metered} · {t.tokens} {model.withTokens ? `${model.inputTokens ?? 0} / ${model.outputTokens ?? 0}` : t.unknown}</p>
              <p>{t.quality} · {model.quality ? model.quality.passed+'/'+model.quality.checked : t.unknown}</p>
            </article>) : <p>{t.unknown}</p>}</details>
          </details>)}
        </section>
        <details><summary>{t.incident}</summary>
          <label className="mansur-check"><input type="checkbox" checked={filter} onChange={(event)=>setFilter(event.target.checked)}/>
            {locale==='ru' ? 'Только открытые' : 'Тек ашық оқиғалар'}</label>
          <p>{t.resolveNote}</p>
          {view.incidents.length ? <ul>{view.incidents.filter((event)=>inScope(event.subject) && (!filter || !event.resolvedAt)).map((event)=>
            <li key={event.id}><p>{displayDate(event.at)} · {name(event.subject)} · {t.severity[event.severity]} · {issueText[locale][event.issue]}</p>
              <code>{event.task}</code> {event.resolvedAt ? t.resolved : confirmed(event.id,t.resolve,()=>({action:'resolve',id:event.id}))}</li>)}</ul> : <p>{t.empty}</p>}
        </details>
        <details><summary>{t.proposals}</summary>
          {view.proposals.length ? view.proposals.filter((proposal)=>inScope(proposal.subject)).map((proposal)=><details key={proposal.id}>
            <summary>{name(proposal.subject)} · {kinds[locale][proposal.kind]} · {states[locale][proposal.state]}</summary>
            <p>{t.issue} · {issueText[locale][proposal.issue]}</p>
            <details><summary>{t.incident} · {proposal.evidence.length}</summary><ul>{proposal.evidence.map((id)=><li key={id}><code>{id}</code></li>)}</ul></details>
            {proposal.before && <p className="mansur-academy-text">{t.before} · {presentation(proposal,proposal.before)}</p>}
            {proposal.after && <p className="mansur-academy-text">{t.after} · {presentation(proposal,proposal.after)}</p>}
            {proposal.verifiedAt && <p>{t.verified}</p>}
            {proposal.comparison && <p>{t.sample} · {proposal.comparison.status==='observed'
              ? `${proposal.comparison.model} · ${t.scope} · ${proposal.comparison.before?.passed}/${proposal.comparison.before?.checked} → ${proposal.comparison.after?.passed}/${proposal.comparison.after?.checked}`
              : t.unknown}</p>}
            {supported[proposal.state].filter((action)=>action!=='rollback' || proposal.kind!=='retrain').map((action)=>
              confirmed(proposal.id+action,actionName[action],()=>({action,id:proposal.id})))}
          </details>) : <p>{t.empty}</p>}
        </details>
        <details><summary>{t.decision}</summary>
          {view.decisions.length ? <ul>{view.decisions.map(({proposal,action,at},index)=>
            <li key={proposal+index}>{displayDate(at)} · {actionName[action]} · <code>{proposal}</code></li>)}</ul> : <p>{t.empty}</p>}
        </details>
        <details><summary>{t.office}</summary>
          {view.office.length ? <ul>{view.office.filter((event)=>inScope(event.subject)).map((event)=><li key={event.id}>
            {displayDate(event.at)} · {name(event.subject)} · {officeText[locale][event.state]} {event.task && <code>{event.task}</code>}</li>)}</ul> : <p>{t.empty}</p>}
        </details>
        <fieldset><legend>{t.report}</legend><p>{t.reportHint} · {view.schedule.zone}</p>
          {(['daily','weekly','telegram'] as const).map((key)=><label className="mansur-check" key={key}>
            <input type="checkbox" checked={settings[key]} onChange={(event)=>setSettings({...settings,[key]:event.target.checked})}/>{t[key]}</label>)}
          <label>{t.hour}<input type="number" min={0} max={23} value={settings.hour} onChange={(event)=>setSettings({...settings,hour:Number(event.target.value)})}/></label>
          <label>{t.weekday}<select value={settings.weekday} onChange={(event)=>setSettings({...settings,weekday:Number(event.target.value)})}>
            {t.weekdays.map((day,index)=><option key={day} value={index}>{day}</option>)}</select></label>
          {confirmed('schedule',t.save,()=>({action:'schedule',...settings,locale}))}
        </fieldset>
        <details><summary>{t.reports}</summary>{view.reports.length ? <ul>{view.reports.map((report)=><li key={report.id}>
          {t.reportKind[report.cadence]} · {displayDate(report.from)} – {displayDate(report.to)}
          <p>{summary(report.summary)} · {cost(report.summary)} · {t.reviewer} {report.summary.reviewed} · {t.incident} {report.summary.incidents}</p></li>)}</ul> : <p>{t.empty}</p>}</details>
      </>}
    </div>
  </dialog>
}
