import { useState } from 'react'
import type { SystemDiagnostics as Report } from '../../shared/diagnostics'
import type { Locale } from '../../shared/protocol'
import type { conversationApi } from '../api'

const copy={
  ru:{
    title:'Диагностика системы',run:'Проверить локально',failed:'Отчёт недоступен.',schema:'Схема SQLite',
    studies:'Исследования: завершены / прерваны / доступны к проверке',reserve:'Резерв USD',
    readiness:{blocked:'Перед профессиональной работой устраните блокировки.',
      needs_evidence:'Для допуска требуются проверенная программа, экзамен и решение владельца.',
      requires_acceptance:'Локальные проверки пройдены. Профессиональную готовность подтверждает владелец.'},
    states:{ok:'Работает',attention:'Требует внимания',error:'Ошибка',not_configured:'Требует настройки',not_checked:'Требует отдельной проверки'},
    areas:{sqlite:'SQLite и целостность данных',contracts:'Контракты ответов',research:'Сохранённые исследования',roles:'Координация и роли',
      models:'Настроенные облачные модели',finance:'Финансы и резервы',factory:'Реестр агентов',academy:'Академия и действующие допуски',
      accountability:'Ответственность и инциденты',autonomy:'Автономные задания',telegram:'Telegram',tailscale:'Tailscale',backup:'Резервные копии',
      external:'Актуальные источники и реальные модели',professional:'Профессиональная готовность'},
  },
  kk:{
    title:'Жүйе диагностикасы',run:'Жергілікті тексеру',failed:'Есеп қолжетімсіз.',schema:'SQLite схемасы',
    studies:'Зерттеулер: аяқталды / үзілді / тексеруге болады',reserve:'Резерв USD',
    readiness:{blocked:'Кәсіби жұмыс алдында бұғаттау себептерін жойыңыз.',
      needs_evidence:'Рұқсатқа тексерілген бағдарлама, емтихан және иесінің шешімі қажет.',
      requires_acceptance:'Жергілікті тексерулер өтті. Кәсіби дайындықты иесі растайды.'},
    states:{ok:'Жұмыс істейді',attention:'Назар аудару қажет',error:'Қате',not_configured:'Баптау қажет',not_checked:'Бөлек тексеру қажет'},
    areas:{sqlite:'SQLite және деректер тұтастығы',contracts:'Жауап келісімдері',research:'Сақталған зерттеулер',roles:'Үйлестіру және рөлдер',
      models:'Бапталған бұлттық модельдер',finance:'Қаржы және резервтер',factory:'Агенттер тізілімі',academy:'Академия және қолданыстағы рұқсаттар',
      accountability:'Жауапкершілік және оқиғалар',autonomy:'Дербес тапсырмалар',telegram:'Telegram',tailscale:'Tailscale',backup:'Сақтық көшірмелер',
      external:'Өзекті дереккөздер мен нақты модельдер',professional:'Кәсіби дайындық'},
  },
} as const

export function SystemDiagnostics({client,locale}:{client:ReturnType<typeof conversationApi>['agents'];locale:Locale}) {
  const t=copy[locale]
  const [report,setReport]=useState<Report>()
  const [busy,setBusy]=useState(false)
  const [failed,setFailed]=useState(false)
  const run=async()=>{
    setBusy(true)
    setFailed(false)
    try { setReport(await client.systemDiagnostics()) } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  return <details>
    <summary>{t.title}</summary>
    <button type="button" className="bl-btn" disabled={busy} onClick={()=>void run()}>{t.run}</button>
    {failed && <p role="alert">{t.failed}</p>}
    {report && <section aria-label={t.title}>
      <p role="status">{t.readiness[report.professional]}</p>
      <p>{t.schema} {report.schema ?? '—'} · {t.reserve} {report.finance.reservedNanos===null ? '—' :
        (report.finance.reservedNanos/1e9).toLocaleString(locale,{maximumFractionDigits:9})}</p>
      <p>{t.studies} · {report.studies.completed} / {report.studies.interrupted} / {report.studies.reviewable}</p>
      <dl>{report.checks.map(({area,state,count})=><div key={area}>
        <dt>{t.areas[area]}</dt><dd>{t.states[state]}{count!==undefined && ' · '+count}</dd>
      </div>)}</dl>
    </section>}
  </details>
}
