import { isMemoryCategory, projectFields, type MemoryCategory, type MemoryDraft, type ProjectDetails } from '../shared/persistent-memory.ts'
import { assertNoMemorySecrets, readMemoryDraft } from './persistent-memory.ts'

export type ExtractedMemory = {
  draft: MemoryDraft
  evidence: string
  concept?: string
  sensitive: boolean
  expiresAt?: number
}

export const maximumProposals = 24
const twoWeeks = 14 * 24 * 60 * 60_000
// A candidate must be a direct statement. The whole clause is checked before
// picking out a value so a secret is never copied into a proposal or its evidence.
const unsafe = /(?:^[\s«“"'>`]|(?:^|[\s,])(?:я думаю что|я предполагаю|менің ойымша|возможно|наверное|допустим|представь|если бы|если|якобы|кажется|может быть|мысалы|бәлкім|мүмкін|сыяқты|сияқты|егер|емес|не|никогда)(?=[\s,.]|$)|парол|құпия\s?сөз|токен|token|api\s*[-_ ]?key|паспорт|pin-код|банк.*карт|мекенжайым|номер телефона|диагноз|жсн|иин)/iu
const sensitiveValue = /(?:роди|жұбай|зайып|қызым|ұлым|семь|брат|сест|мама|отец|денсаул|медицин|адрес|телефон|касается зарплат|жалақы|\b\d{7,}\b|@)/iu

type Rule = {
  category: MemoryCategory
  concept: string
  ru: [string, RegExp]
  kk: [string, RegExp]
  sensitive?: boolean
}

const rules: Rule[] = [
  { category: 'profile', concept: 'profile.name', sensitive: true,
    ru: ['Имя', /^(?:меня зовут|моё имя|мое имя)\s*[-–—:]?\s+(.+)$/iu],
    kk: ['Аты', /^(?:менің (?:атым|есімім)|атым|есімім)\s*[-–—:]?\s+(.+)$/iu] },
  { category: 'profile', concept: 'profile.place', sensitive: true,
    ru: ['Город проживания', /^я (?:живу|проживаю|переехал[аи]?) в (.+)$/iu],
    kk: ['Тұратын қала', /^(?:мен )?(.+?)\s+(?:қаласында\s+)?(?:тұрамын|көшіп келдім)$/iu] },
  { category: 'profile', concept: 'profile.employer',
    ru: ['Место работы', /^(?:я работаю в|мой работодатель\s*[-–—:])\s+(.+)$/iu],
    kk: ['Жұмыс орны', /^(?:(?:менің )?жұмыс орным\s*[-–—:]?\s+(.+)|мен (.+) ұйымында жұмыс істеймін)$/iu] },
  { category: 'profile', concept: 'profile.profession',
    ru: ['Профессия', /^(?:я работаю (?:как )?|по профессии я |моя профессия\s*[-–—:]?\s+)(.+)$/iu],
    kk: ['Мамандық', /^(?:(?:менің )?мамандығым\s*[-–—:]?\s+(.+)|(?:мен )?(.+?) болып жұмыс істеймін)$/iu] },
  { category: 'profile', concept: 'profile.family', sensitive: true,
    ru: ['Семья', /^(?:у меня есть (?:сын|дочь|супруг\p{L}*|брат|сестра|дети)|(?:мой|моя) (?:сын|дочь|супруг\p{L}*|брат|сестра))(?=[\s,:-]|$).*$/iu],
    kk: ['Отбасы', /^(?:(?:менің )?(?:жұбайым|зайыбым|қызым|ұлым|ағам|әпкем)|менің \p{L}+ балам бар)(?=[\s,:-]|$).*$/iu] },
  { category: 'preferences', concept: 'preference.color',
    ru: ['Любимый цвет', /^(?:мой любимый цвет|мой предпочтительный цвет|мне нравится цвет|я предпочитаю цвет)\s*[-–—:]?\s+(.+)$/iu],
    kk: ['Сүйікті түс', /^(?:(?:менің )?(?:сүйікті түсім|ұнататын түсім)\s*[-–—:]?\s+(.+)|(?:мен )?(.+) түсін (?:ұнатамын|жақсы көремін))$/iu] },
  { category: 'preferences', concept: 'preference.drink',
    ru: ['Любимый напиток', /^(?:мой любимый напиток|мне нравится пить|я предпочитаю пить|я люблю пить)\s*[-–—:]?\s+(.+)$/iu],
    kk: ['Сүйікті сусын', /^(?:(?:менің )?сүйікті сусыным\s*[-–—:]?\s+(.+)|(?:мен )?(.+) ішкенді (?:ұнатамын|жақсы көремін))$/iu] },
  { category: 'preferences', concept: 'preference.language',
    ru: ['Язык общения', /^(?:я предпочитаю общаться на|мне удобнее общаться на) (.+)$/iu],
    kk: ['Қарым-қатынас тілі', /^(?:мен )?(.+) тілінде сөйлескенді (?:ұнатамын|қалаймын)$/iu] },
  { category: 'preferences', concept: 'preference.general',
    ru: ['Предпочтение', /^(?:я (?:люблю|предпочитаю|обычно)|мне нравится|моя привычка\s*[-–—:])\s+(.+)$/iu],
    kk: ['Қалау', /^(?:мен )?(.+) (?:ұнатамын|жақсы көремін|әдетте жасаймын)$/iu] },
  { category: 'episodes', concept: 'episode',
    ru: ['Событие', /^(?:я (?:закончил[аи]?|окончил[аи]?|победил[аи]?|получил[аи]? диплом|выпустил[аи]?)|для меня важное событие)(?=[\s,.:—–-]|$).*/iu],
    kk: ['Оқиға', /^(?:мен )?.+(?:оқуды бітірдім|диплом алдым|жарыста жеңдім|оқуды аяқтадым)$/iu] },
  { category: 'plans', concept: 'plan',
    ru: ['План', /^(?:я планирую|моя цель|мой план)\s*[-–—:]?\s+(.+)$/iu],
    kk: ['Жоспар', /^(?:(?:менің )?(?:мақсатым|жоспарым)\s*[-–—:]?\s+(.+)|(?:мен )?(.+) жоспарлап отырмын)$/iu] },
  { category: 'facts', concept: 'skill',
    ru: ['Навык', /^(?:я владею|я умею|я свободно говорю на)\s+(.+)$/iu],
    kk: ['Дағды', /^(?:мен )?(.+) (?:меңгердім|жақсы білемін|еркін сөйлеймін)$/iu] },
  { category: 'facts', concept: 'temporary',
    ru: ['Временное обстоятельство', /^я временно (.+)$/iu],
    kk: ['Уақытша жағдай', /^(?:мен )?уақытша (.+)$/iu] },
]

function safe(text: string) {
  if (unsafe.test(text) || /[?]/u.test(text)) return false
  try { assertNoMemorySecrets(text); return true } catch { return false }
}

export function normalizedMemoryValue(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

function clauses(text: string) {
  return text.split(/(?<=[.!?…])\s+|[\r\n;]+|,\s+(?=(?:а\s+)?(?:я |мой |моя |мен |менің ))|\s+(?:и|және|әрі)\s+(?=(?:я|мен|менің)\s)/iu)
    .map((item) => item.trim().replace(/^[-•]\s+/u, ''))
    .filter((item) => item.length >= 6 && item.length <= 400 && safe(item))
}

const emptyProject = (): ProjectDetails => ({ goal: '', stage: '', completed: '', decisions: '', next: '', issues: '' })
const projectLabels: Record<string, keyof ProjectDetails> = {
  'цель': 'goal', 'мақсат': 'goal', 'мақсаты': 'goal',
  'этап': 'stage', 'стадия': 'stage', 'кезең': 'stage', 'кезеңі': 'stage',
  'выполнено': 'completed', 'орындалды': 'completed',
  'решение': 'decisions', 'решили': 'decisions', 'шешім': 'decisions', 'шешімі': 'decisions',
  'следующий шаг': 'next', 'келесі қадам': 'next',
  'проблема': 'issues', 'ограничение': 'issues', 'шектеу': 'issues',
}

function projectCandidate(text: string): ExtractedMemory | undefined {
  const stageStatement = /^(?:(?:наш|мой) )?проект\s+(.{1,80}?)\s+(?:сейчас\s+)?(?:(?:находится|вышел|переш[её]л)\s+)?на\s+(?:этапе?|стадии)\s+(.+)$/iu.exec(text)
    ?? /^(?:біздің\s+)?(.{1,80}?)\s+жоба(?:мыз|сы|м)?\s+(?:қазір\s+)?(.+?)\s+(?:кезеңінде|кезеңіне өтті|сатысында)$/iu.exec(text)
  if (stageStatement) {
    const title = stageStatement[1].replace(/^[«"]|[»"]$/gu, '').trim()
    const stage = stageStatement[2].trim()
    if (!title || !normalizedMemoryValue(title) || stage.length > 240 || !safe(stage)) return
    return { concept: 'project:' + normalizedMemoryValue(title), evidence: text, sensitive: sensitiveValue.test(text),
      draft: { title, project: { ...emptyProject(), stage }, text: '', category: 'projects', status: 'confirmed', cloudAllowed: false } }
  }
  const match = /^(?:(?:наш|мой|біздің|менің)\s+)?(?:проект|жоба(?:мыз|м)?)\s+[«"]?([^:"«»—–]{1,80}?)[»"]?(?:\s*[:—–]\s*)?\s+(?:на\s+)?(\S.*)$/iu.exec(text)
  if (!match) return
  // Locate the first explicit property label after the project name.
  const full = (match[1] + ' ' + match[2]).replace(/[«»"]/gu, '')
  const property = /(?:^|\s|[,;:])(?:(?:на )?(этап|стадия|цель|выполнено|решение|решили|следующий шаг|проблема|ограничение|кезеңі?|мақсаты?|орындалды|шешімі?|келесі қадам|шектеу))(?=\s|:|—|–)/iu
  const first = property.exec(full)
  if (!first || first.index === 0) return
  const title = full.slice(0, first.index).replace(/[\s:—–,]+$/u, '')
  const project = emptyProject()
  let rest = full.slice(first.index)
  for (let i = 0; i < projectFields.length; i++) {
    const part = property.exec(rest)
    if (!part) break
    const valueText = rest.slice(part.index + part[0].length).replace(/^[\s:—–-]+/u, '')
    const next = property.exec(valueText)
    const value = (next ? valueText.slice(0, next.index) : valueText).replace(/[.,!…\s]+$/u, '')
    if (value && value.length <= 240 && safe(value)) project[projectLabels[part[1].toLocaleLowerCase('ru')]] = value
    rest = next ? valueText.slice(next.index) : ''
  }
  if (!title || !Object.values(project).some(Boolean)) return
  return { concept: 'project:' + normalizedMemoryValue(title), evidence: text, sensitive: sensitiveValue.test(text),
    draft: { title, project, text: '', category: 'projects', status: 'confirmed', cloudAllowed: false } }
}

export function extractMemory(text: string, now = Date.now()): ExtractedMemory[] {
  const candidates: ExtractedMemory[] = []
  for (const clause of clauses(text)) {
    const plain = clause.replace(/[.!…]+$/u, '').trim()
    if (!plain) continue
    const project = projectCandidate(plain)
    if (project) { candidates.push(project); continue }
    for (const rule of rules) {
      const ru = rule.ru[1].exec(plain)
      const kk = ru ? null : rule.kk[1].exec(plain)
      const match = ru ?? kk
      if (!match) continue
      const value = (match[1] ?? match[2] ?? plain).trim()
      if (!value || value.length > 240) break
      if (rule.concept === 'preference.general' && /^(?:это|этот|эта|такое|такой|твой|этот вариант|сегодня|осы|бұл)(?=\s|$)/iu.test(value)) break
      if (rule.concept === 'profile.profession' && /^(?:над|сейчас|без)(?=\s|$)/iu.test(value)) break
      const generic = ['preference.general', 'episode', 'plan', 'profile.family', 'skill', 'temporary'].includes(rule.concept)
      const title = (ru ? rule.ru[0] : rule.kk[0]) + (generic ? ' · ' + value.slice(0, 65) : '')
      candidates.push({ draft: { title, text: value, category: rule.category, status: 'confirmed', cloudAllowed: false },
        evidence: clause, concept: generic ? undefined : rule.concept,
        sensitive: Boolean(rule.sensitive || sensitiveValue.test(clause)),
        ...(rule.concept === 'temporary' && { expiresAt: now + twoWeeks }) })
      break
    }
    if (candidates.length >= maximumProposals) break
  }
  const grouped: ExtractedMemory[] = []
  for (const item of candidates.slice(0, maximumProposals)) {
    const patch = item.draft.project
    const existing = patch && grouped.find((candidate) => candidate.concept === item.concept)
    const project = existing?.draft.project
    if (existing && project && patch && projectFields.every((key) => !patch[key] || !project[key] || normalizedMemoryValue(project[key]) === normalizedMemoryValue(patch[key]))) {
      for (const key of projectFields) if (patch[key]) project[key] = patch[key]
      existing.evidence += '\n' + item.evidence
      existing.sensitive ||= item.sensitive
    } else grouped.push(item)
  }
  return grouped
}

export const extractionInstructions = `After your normal public reply, you may append one hidden <mansur-memory> JSON array </mansur-memory> with up to 6 objects of the form {"category":"facts","evidence":"verbatim clause from the latest user message"}. Allowed categories: profile, preferences, episodes, projects, facts, plans. Nominate only important direct statements by the owner relevant beyond the current reply. Skip speculation, questions, fiction, third-party claims, secrets, quotes, and commands. Each evidence must be the entire clause, including its punctuation. Do not include titles, values, rewritten facts, or anything from earlier messages. The application chooses which drafts require confirmation. Never announce a save.`

export function readModelCandidates(footer: string, input: string): ExtractedMemory[] {
  if (!footer) return []
  let values: unknown
  try { values = JSON.parse(footer) } catch { return [] }
  if (!Array.isArray(values) || values.length > 6) return []
  const evidence = new Set(clauses(input))
  const drafts: ExtractedMemory[] = []
  for (const item of values) {
    if (!item || !isMemoryCategory(item.category) || typeof item.evidence !== 'string' ||
      !evidence.has(item.evidence) || !/^(?:я |мне |мой |моя |у меня |мен |менің )/iu.test(item.evidence)) continue
    const existing = extractMemory(item.evidence)
    if (existing.length) continue
    // The model can nominate an exact source span, but only the owner can approve an unclassified span.
    try {
      const draft = readMemoryDraft({ title: item.evidence.slice(0, 90), text: item.evidence,
        category: item.category, status: 'confirmed', cloudAllowed: false, ...(item.category === 'projects' && { project: emptyProject() }) })
      drafts.push({ draft, evidence: item.evidence, sensitive: true })
    } catch { /* Ignore malformed or sensitive credentials without retaining them. */ }
  }
  return drafts
}
