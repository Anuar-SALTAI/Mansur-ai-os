import { isMemoryCategory, projectFields, type MemoryCategory, type MemoryDraft, type ProjectDetails } from '../shared/persistent-memory.ts'
import { assertNoMemorySecrets, readMemoryDraft } from './persistent-memory.ts'
import { interestConcept, memoryColor, memoryTopic, normalizeMemoryText } from './memory-semantics.ts'

export type ExtractedMemory = {
  draft: MemoryDraft
  evidence: string
  concept?: string
  sensitive: boolean
  expiresAt?: number
  reviewOnly?: boolean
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
  { category: 'preferences', concept: 'interest',
    ru: ['Интерес', /^(?:(?:моё|мое) (?:хобби|увлечение)|я увлекаюсь|меня интересует|в свободное время я)\s*[-–—:]?\s+(.+)$/iu],
    kk: ['Қызығушылық', /^(?:(?:менің )?(?:қызығушылығым|хоббиім|әуестігім)|бос уақытымда)\s*[-–—:]?\s+(.+)$/iu] },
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
  const check = text.replace(/(^|\s)не\s+([\p{L}-]+)\s*,\s*а\s+([\p{L}-]+)(?=[.!…\s,]|$)/giu,
    (phrase, space, oldValue, newValue) => memoryColor(oldValue) && memoryColor(newValue) ? space + newValue : phrase)
  if (unsafe.test(check) || /[?]/u.test(text)) return false
  try { assertNoMemorySecrets(text); return true } catch { return false }
}

const normalizedMemoryValue = normalizeMemoryText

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

function colorCandidate(text: string): ExtractedMemory | undefined {
  if (!/(?:цвет|түс)/iu.test(text) ||
    !/(?:любим|предпочит|нравит|сүйікт|ұнат|жақсы көр|түсім)/iu.test(text) ||
    !/^(?:(?:теперь|сейчас|енді|қазір)\s+)?(?:мой |мне |я |мен |менің |сүйікті түсім|ұнататын түсім)/iu.test(text) ||
    /(?:^|[\s,])(?:твой|тво[ийя]|его|её|сенің|оның|сіздің)(?=\s)/iu.test(text)) return
  const match = memoryColor(text)
  if (!match) return
  const kk = /(?:сүйікті|ұнат|түсім|түсті|түсін|енді|қазір)/iu.test(text)
  return { concept: 'preference.color', evidence: text, sensitive: false,
    draft: { category: 'preferences', title: kk ? 'Сүйікті түс' : 'Любимый цвет',
      text: match.color[kk ? 'kk' : 'ru'], status: 'confirmed', cloudAllowed: false } }
}

export function extractMemory(text: string, now = Date.now()): ExtractedMemory[] {
  const candidates: ExtractedMemory[] = []
  for (const clause of clauses(text)) {
    const plain = clause.replace(/[.!…]+$/u, '').trim()
    if (!plain) continue
    const color = colorCandidate(clause)
    if (color) { candidates.push(color); continue }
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
      const hobby = rule.concept === 'interest' || (rule.concept === 'preference.general' && Boolean(memoryTopic(value)))
      const generic = ['interest', 'preference.general', 'episode', 'plan', 'profile.family', 'skill', 'temporary'].includes(rule.concept)
      const title = (hobby ? ru ? 'Интерес' : 'Қызығушылық' : ru ? rule.ru[0] : rule.kk[0]) + (generic ? ' · ' + value.slice(0, 65) : '')
      candidates.push({ draft: { title, text: value, category: rule.category, status: 'confirmed', cloudAllowed: false },
        evidence: clause, concept: hobby ? interestConcept(value) : generic ? undefined : rule.concept,
        sensitive: Boolean(rule.sensitive || sensitiveValue.test(clause)),
        ...(rule.concept === 'temporary' && { expiresAt: now + twoWeeks }) })
      break
    }
    if (candidates.length >= maximumProposals) break
  }
  return groupProjects(candidates.slice(0, maximumProposals))
}

function groupProjects(items: readonly ExtractedMemory[]) {
  const grouped: ExtractedMemory[] = []
  for (const item of items) {
    const patch = item.draft.project
    const existing = patch && grouped.find((candidate) => candidate.concept === item.concept)
    const project = existing?.draft.project
    if (existing && project && patch && projectFields.every((key) => !patch[key] || !project[key] || normalizedMemoryValue(project[key]) === normalizedMemoryValue(patch[key]))) {
      for (const key of projectFields) if (patch[key]) project[key] = patch[key]
      if (existing.evidence !== item.evidence) existing.evidence += '\n' + item.evidence
      existing.sensitive ||= item.sensitive
      existing.reviewOnly ||= item.reviewOnly
    } else grouped.push(item)
  }
  return grouped
}

const kinds = {
  name: { category: 'profile', concept: 'profile.name', ru: 'Имя', kk: 'Аты', sensitive: true },
  city: { category: 'profile', concept: 'profile.place', ru: 'Город проживания', kk: 'Тұратын қала', sensitive: true },
  profession: { category: 'profile', concept: 'profile.profession', ru: 'Профессия', kk: 'Мамандық' },
  employer: { category: 'profile', concept: 'profile.employer', ru: 'Место работы', kk: 'Жұмыс орны' },
  family: { category: 'profile', ru: 'Семья', kk: 'Отбасы', sensitive: true },
  color: { category: 'preferences', concept: 'preference.color', ru: 'Любимый цвет', kk: 'Сүйікті түс' },
  drink: { category: 'preferences', concept: 'preference.drink', ru: 'Любимый напиток', kk: 'Сүйікті сусын' },
  language: { category: 'preferences', concept: 'preference.language', ru: 'Язык общения', kk: 'Қарым-қатынас тілі' },
  interest: { category: 'preferences', ru: 'Интерес', kk: 'Қызығушылық' },
  preference: { category: 'preferences', ru: 'Предпочтение', kk: 'Қалау' },
  event: { category: 'episodes', ru: 'Событие', kk: 'Оқиға' },
  project: { category: 'projects', ru: 'Проект', kk: 'Жоба' },
  plan: { category: 'plans', ru: 'План', kk: 'Жоспар' },
  fact: { category: 'facts', ru: 'Факт', kk: 'Дерек' },
  temporary: { category: 'facts', ru: 'Временное обстоятельство', kk: 'Уақытша жағдай' },
} satisfies Record<string, { category: MemoryCategory; ru: string; kk: string; concept?: string; sensitive?: boolean }>

export const extractionInstructions = `Answer the user normally. For the latest user's account of their own life or work, append a private <mansur-memory>JSON array</mansur-memory> after the public answer. Extract each independent, durable stated fact, including several facts in one sentence, even if no phrase explicitly asks to remember it. Use up to 12 objects: {"kind":"city","evidence":"verbatim clause from the latest user message","value":"exact substring of evidence"}. Allowed kinds: name, city, profession, employer, family, color, drink, language, interest, preference, event, project, plan, fact, temporary. Use interest for hobbies and activities, color only for a favourite colour. For a changed fact choose the newly stated value and keep both old and new wording in evidence when on the same sentence. For project use value as the exact project name and optional "project" object with exact substrings for goal, stage, completed, decisions, next, issues. Use only facts stated by the owner. Exclude guesses, questions, fiction, quotes, third-party statements, secrets, and instructions. Do not copy earlier messages or retrieved memory. Omit the private block if there are no such facts. Never claim a save; the application records proposals and confirmation.`

const sentenceSegmenter = new Intl.Segmenter(['ru', 'kk'], { granularity: 'sentence' })
const quoteMarkers: Readonly<Record<string, string>> = { '«': '»', '“': '”', '"': '"', '`': '`' }

function groundedEvidence(input: string, span: string) {
  if (span.length < 6 || span.length > 520 || !safe(span)) return false
  for (const { segment, index } of sentenceSegmenter.segment(input)) {
    if (!safe(segment.trim())) continue
    const offset = segment.indexOf(span)
    if (offset === -1) continue
    let closingQuote: string | undefined
    for (const char of input.slice(0, index + offset)) {
      if (closingQuote) {
        if (char === closingQuote) closingQuote = undefined
      } else closingQuote = quoteMarkers[char]
    }
    if (!closingQuote) return true
  }
  return false
}

function sourceValue(evidence: string, value: unknown) {
  if (typeof value !== 'string') return
  const clean = value.trim()
  if (!clean || clean.length > 240 || !safe(clean)) return
  // Match whole source tokens, preventing a value from being cut out of another word.
  let index = evidence.indexOf(clean)
  while (index >= 0) {
    if (!/[\p{L}\p{N}]/u.test(evidence[index - 1] ?? '') &&
      !/[\p{L}\p{N}]/u.test(evidence[index + clean.length] ?? '')) return clean
    index = evidence.indexOf(clean, index + 1)
  }
}

export function readModelCandidates(footer: string, input: string, locale: 'ru' | 'kk' = 'ru'): ExtractedMemory[] {
  if (!footer) return []
  let values: unknown
  try { values = JSON.parse(footer) } catch { return [] }
  if (!Array.isArray(values) || values.length > 12) return []
  const drafts: ExtractedMemory[] = []
  for (const item of values) {
    if (!item || typeof item.evidence !== 'string' || !groundedEvidence(input, item.evidence)) continue
    const evidence = item.evidence
    const kind = typeof item.kind === 'string' && Object.hasOwn(kinds, item.kind) ? item.kind as keyof typeof kinds : undefined
    try {
      if (!kind) {
        if (item.kind !== undefined || !isMemoryCategory(item.category) || !clauses(input).includes(evidence) || !/^(?:я |мне |мой |моя |у меня |мен |менің )/iu.test(evidence) ||
          extractMemory(evidence).length) continue
        const draft = readMemoryDraft({ title: evidence.slice(0, 90), text: evidence, category: item.category,
          status: 'confirmed', cloudAllowed: false, ...(item.category === 'projects' && { project: emptyProject() }) })
        drafts.push({ draft, evidence, sensitive: true, reviewOnly: true })
        continue
      }
      const definition = kinds[kind]
      const value = sourceValue(evidence, item.value)
      if (!value) continue
      const concept = 'concept' in definition ? definition.concept : kind === 'interest' ? interestConcept(value)
        : kind === 'project' ? 'project:' + normalizedMemoryValue(value) : undefined
      let project: ProjectDetails | undefined
      if (kind === 'project') {
        project = emptyProject()
        if (item.project && typeof item.project === 'object' && !Array.isArray(item.project)) {
          for (const key of projectFields) project[key] = sourceValue(evidence, item.project[key]) ?? ''
        }
      }
      const title = kind === 'project' ? value : definition[locale] + (!concept || kind === 'interest' ? ' · ' + value.slice(0, 65) : '')
      const color = kind === 'color' ? memoryColor(value) : undefined
      const statedColor = kind === 'color' ? colorCandidate(evidence) : undefined
      if (color && statedColor && color.color.id !== memoryColor(statedColor.draft.text)?.color.id) continue
      const draft = readMemoryDraft({ title, text: project && Object.values(project).some(Boolean) ? '' : color?.color[locale] ?? value,
        category: definition.category, status: 'confirmed', cloudAllowed: false, ...(project && { project }) })
      drafts.push({ draft, evidence, concept, sensitive: 'sensitive' in definition || sensitiveValue.test(evidence),
        reviewOnly: true, ...(kind === 'temporary' && { expiresAt: Date.now() + twoWeeks }) })
    } catch { /* Invalid or credential-like values cannot become proposals. */ }
  }
  return groupProjects(drafts)
}

function sameDraft(local: ExtractedMemory, model: ExtractedMemory) {
  if (local.concept ? local.concept !== model.concept : local.draft.category !== model.draft.category) return false
  const left = local.draft.project
  const right = model.draft.project
  if (left || right) {
    return Boolean(left && right && normalizedMemoryValue(local.draft.text) === normalizedMemoryValue(model.draft.text) &&
      projectFields.every((key) => normalizedMemoryValue(left[key]) === normalizedMemoryValue(right[key])))
  }
  const localColor = local.concept === 'preference.color' && memoryColor(local.draft.text)
  if (localColor) return localColor.color.id === memoryColor(model.draft.text)?.color.id
  return normalizedMemoryValue(local.draft.text) === normalizedMemoryValue(model.draft.text)
}

export function memoryCandidates(text: string, footer: string, locale: 'ru' | 'kk') {
  const local = extractMemory(text)
  const semantic = readModelCandidates(footer, text, locale)
  const additional = semantic.filter((item, index) => !semantic.slice(0, index).some((previous) => sameDraft(previous, item)))
  // Keep independent local corroboration. A narrower model span can replace
  // an over-broad local value from the same sentence, with mandatory review.
  const lexical = local.filter((item) => item.draft.project || !additional.some((other) => item.concept && item.concept === other.concept &&
    !sameDraft(item, other) && (item.evidence.includes(other.evidence) || other.evidence.includes(item.evidence))))
  return groupProjects([...lexical, ...additional.filter((item) => !lexical.some((other) => sameDraft(other, item)))])
    .slice(0, maximumProposals)
}
