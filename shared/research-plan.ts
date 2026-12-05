import type { SearchLanguage } from './internet.ts'

type Concept = { aliases: string; labels: readonly [string, string, string]; sector?: string }
const vocabulary = {
  kazakhstan: { aliases: 'қазақстан казахстан kazakhstan кз kz', labels: ['Қазақстан', 'Казахстан', 'Kazakhstan'] },
  uzbekistan: { aliases: 'өзбекстан узбекистан uzbekistan', labels: ['Өзбекстан', 'Узбекистан', 'Uzbekistan'] },
  kyrgyzstan: { aliases: 'қырғызстан киргиз кыргыз kyrgyzstan', labels: ['Қырғызстан', 'Кыргызстан', 'Kyrgyzstan'] },
  russia: { aliases: 'ресей россий росси russia', labels: ['Ресей', 'Россия', 'Russia'] },
  china: { aliases: 'қытай китай china chinese', labels: ['Қытай', 'Китай', 'China'] },
  france: { aliases: 'франц france french', labels: ['Франция', 'Франция', 'France'] },
  germany: { aliases: 'герман germany german', labels: ['Германия', 'Германия', 'Germany'] },
  unitedStates: { aliases: 'ақш сша usa united+states', labels: ['АҚШ', 'США', 'United States'] },
  demography: { aliases: 'демограф demograph населени population халық тұрғындар residents', labels: ['демографиялық статистика', 'демографическая статистика', 'demographic statistics'], sector: 'demography' },
  births: { aliases: 'рождаем рождени родивш туу туылған туғандар births fertility born', labels: ['туу', 'рождаемость', 'births'], sector: 'demography' },
  deaths: { aliases: 'смерт умерш өлім қайтыс died death mortality', labels: ['өлім', 'смертность', 'deaths'], sector: 'demography' },
  naturalGrowth: { aliases: 'табиғи+өсім табиғи+қозғалыс естественн+прирост естественн+движен natural+increase natural+growth natural+movement', labels: ['табиғи өсім', 'естественный прирост', 'natural increase'], sector: 'demography' },
  migration: { aliases: 'миграц migration көші қоныс immigration', labels: ['көші-қон', 'миграция', 'migration'], sector: 'demography' },
  inflation: { aliases: 'инфляц inflation тұтыну индекс бағалар consumer prices', labels: ['инфляция тұтыну бағалары', 'инфляция потребительские цены', 'inflation consumer prices'], sector: 'statistics' },
  labor: { aliases: 'еңбек жұмыссыз занятост безработ рын+труд employment unemployment workforce labour+market labor+market', labels: ['жұмыссыздық еңбек нарығы', 'занятость рынок труда', 'employment labour market'], sector: 'statistics' },
  economy: { aliases: 'экономик econom жіө жiө ввп gdp', labels: ['экономика ЖІӨ', 'экономика ВВП', 'economy GDP'], sector: 'statistics' },
  trade: { aliases: 'экспорт импорт export import сауда торгов trade', labels: ['сыртқы сауда', 'внешняя торговля', 'foreign trade'], sector: 'statistics' },
  currency: { aliases: 'теңге тенге tenge бағам валюта валют exchange валютный', labels: ['ресми валюта бағамдары', 'официальные курсы валют', 'official exchange rates'], sector: 'currency' },
  rates: { aliases: 'базалық ставк мөлшерлем interest policy ставка', labels: ['базалық мөлшерлеме', 'базовая ставка', 'policy rate'], sector: 'currency' },
  law: { aliases: 'заңнама заңдар заң ереже заңнам заңны закон кодекс legislation statute adilet әділет норматив', labels: ['заңнама құқықтық актілер', 'законодательство правовые акты', 'legislation legal acts'], sector: 'law' },
  procurement: { aliases: 'мемлекеттік+сатып государствен+закуп госзакуп public+procurement procurement', labels: ['мемлекеттік сатып алу', 'государственные закупки', 'public procurement'], sector: 'procurement' },
  tender: { aliases: 'тендер tender bidder конкурс', labels: ['тендер', 'тендер', 'tender'], sector: 'procurement' },
  procurementDocs: { aliases: 'өтінім конкурстық+құжат заявк конкурсн+документ bid+document', labels: ['өтінім құжаттары', 'документы заявки', 'bid documents'], sector: 'procurement' },
  government: { aliases: 'үкімет министр мемлекеттік госуслуг министерств правительств government ministry administrative egov', labels: ['Үкімет мемлекеттік қызметтер', 'правительство министерства', 'government public services'], sector: 'government' },
  budget: { aliases: 'бюджет budget салық налог taxation', labels: ['бюджет салық', 'бюджет налоги', 'public budget taxes'], sector: 'government' },
  energy: { aliases: 'энергет электр мұнай газ нефть energy electricity oil', labels: ['энергетика электр энергиясы', 'энергетика электричество', 'energy electricity'], sector: 'government' },
  education: { aliases: 'білім школ образован education оқу мектеп', labels: ['білім беру', 'образование', 'education'], sector: 'government' },
  health: { aliases: 'денсаулық здравоохран health медицина медицин', labels: ['денсаулық сақтау', 'здравоохранение', 'public health'], sector: 'government' },
  climate: { aliases: 'климат climate ауа weather погода температура temperature', labels: ['климат ауа райы', 'климат погода', 'climate weather'] },
  geography: { aliases: 'географ geograph карт map rivers өзен река', labels: ['география', 'география', 'geography'] },
  crime: { aliases: 'қылмыс преступ crime robbery', labels: ['қылмыс статистикасы', 'статистика преступности', 'crime statistics'], sector: 'statistics' },
  technology: { aliases: 'технолог technol кремний silicon компьютер artificial интеллект', labels: ['технология компьютер', 'технологии компьютеры', 'technology computers'] },
  science: { aliases: 'ғылым ғылымы наук научн science research зерттеуш', labels: ['ғылыми зерттеулер', 'научные исследования', 'scientific research'] },
  sport: { aliases: 'спорт чемпионат tournament championship матч match', labels: ['спорт чемпионат', 'спорт чемпионат', 'sports championship'] },
} satisfies Record<string, Concept>

export type Facet = keyof typeof vocabulary
const publicRegions = new Set<Facet>(['kazakhstan', 'uzbekistan', 'kyrgyzstan', 'russia', 'china', 'france', 'germany', 'unitedStates'])
export function isPublicRegion(facet: Facet) { return publicRegions.has(facet) }
const definitions = Object.entries(vocabulary).map(([id, value]) =>
  [id as Facet, (value as Concept).aliases.split(' ').map((alias) => alias.split('+'))] as const)
const timeWords = /^(?:бүгін|қазір|биыл|қазіргі|былтыр|соңғы|сегодня|сейчас|нынешн|последн|актуальн|текущ|новост|today|current|latest|recent|now)/u
const intentionWords = /^(?:дереккөз|ресми|дерек|деректер|статистик|мәлімет|ізде|тап|тексер|салыстыр|талда|көрсеткіш|найди|поиск|поискать|поищи|провер|сравн|анализ|проанализ|источник|официаль|показател|статистик|данн|search|verify|compare|analys|analyz|sources?|official|indicators?|statistics|report)/u
const explicitWords = /^(?:ізде|тап|тексер|дереккөз|ресми|найди|поищи|провер|источник|официаль|search|verify|sources?|official)/u
const localOnly = /(?:интернетсіз|без интернета|не ищи в интернете|не используй интернет|offline only|do not (?:search|browse)|интернетті қолданба|интернеттен іздеме)/iu
const privateClause = /(?:^|[^\p{L}])(?:у меня|я родил\p{L}*|мой|моя|мои|моего|моей|менің|мен тудым|мен туғ\p{L}*|my|i was born|личн\p{L}*|служебн\p{L}*|құпия|паспорт|пароль|password|secret|token)(?=$|[^\p{L}])/iu
const ignoredTerms = /^(?:қазақстан|казахстан|kazakhstan|the|of|and|for|на|год|жыл|data|official|статистик|дерек|бюро|бюросы|ұлттық|national)$/u
const languageOrder: SearchLanguage[] = ['kk', 'ru', 'en']

export function researchTokens(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/\p{L}+|\p{N}+/gu) ?? []
}

export function researchLanguage(text: string, fallback: SearchLanguage): SearchLanguage {
  if (/[әғқңөұүһі]/iu.test(text)) return 'kk'
  if (/\p{Script=Cyrillic}/u.test(text)) return 'ru'
  return (text.match(/[a-z]{2,}/giu)?.length ?? 0) >= 3 ? 'en' : fallback
}

export function researchFacets(words: readonly string[]) {
  const matches = (word: string, alias: string) => word === alias || (alias.length >= 3 && word.startsWith(alias))
  return definitions.filter(([, aliases]) => aliases.some((phrase) => words.some((_word, index) =>
    phrase.every((part, offset) => matches(words[index + offset] ?? '', part)))))
    .map(([id]) => id)
}

export function researchYears(words: readonly string[], currentYear: number) {
  return [...new Set(words.filter((word) => /^(?:19|20)\d{2}$/u.test(word) && Number(word) <= currentYear + 1))].slice(0, 4)
}

export function researchIntent(text: string, now = new Date()) {
  if (localOnly.test(text.normalize('NFKC'))) return false
  const words = researchTokens(text)
  const hasIndicators = words.some((word) => intentionWords.test(word))
  const facets = researchFacets(words)
  const publicQuestion = facets.some(isPublicRegion) && facets.some((facet) => (vocabulary[facet] as Concept).sector) &&
    (words.some((word) => /^(?:қанша|қандай|каков|сколько|what|how)/u.test(word)) || text.trimEnd().endsWith('?'))
  return words.some((word) => explicitWords.test(word) || timeWords.test(word)) ||
    publicQuestion || (hasIndicators && (researchYears(words, now.getFullYear()).length > 0 || facets.length > 1))
}

export type PublicSearchPlan = {
  language: SearchLanguage
  queries: readonly { language: SearchLanguage; target: string }[]
  facets: readonly Facet[]
  years: readonly string[]
  terms: readonly string[]
  areas: readonly string[]
  official: boolean
  comparison: boolean
  scoped: boolean
}

function queryFor(facets: readonly Facet[], years: readonly string[], language: SearchLanguage, suffix = '') {
  const index = languageOrder.indexOf(language)
  const period = [...years, suffix].filter(Boolean).join(' ')
  const limit = 140 - period.length - (period ? 1 : 0)
  let terms = ''
  for (const value of new Set(facets.map((facet) => vocabulary[facet].labels[index]))) {
    const joined = [terms, value].filter(Boolean).join(' ')
    if (joined.length <= limit) terms = joined
  }
  return [terms, period].filter(Boolean).join(' ')
}

export function refinePublicQuery(plan: PublicSearchPlan, language: SearchLanguage, observed: readonly Facet[]) {
  const missing = plan.facets.filter((facet) => !isPublicRegion(facet) && !observed.includes(facet))
  const ordered = [...new Set([...plan.facets.filter(isPublicRegion), ...missing, ...plan.facets])]
  const comparison = { kk: 'салыстырмалы кезеңдер', ru: 'сопоставимые периоды', en: 'comparable periods' }
  return queryFor(ordered, plan.years, language, plan.comparison ? comparison[language] : '')
}

function contextFor(text: string, now: Date) {
  const words = researchTokens(text)
  let facets = researchFacets(words)
  if (facets.includes('procurement')) {
    if (words.some((word) => /^(?:құжат|документ|document)/u.test(word)) && !facets.includes('procurementDocs')) {
      facets = [...facets, 'procurementDocs']
    }
    facets = facets.filter((facet) => facet !== 'government')
  }
  const years = researchYears(words, now.getFullYear())
  const areas = [...new Set(facets.flatMap((facet) => {
    const area = (vocabulary[facet] as Concept).sector
    return area ? [area] : []
  }))]
  return { words, facets, years, areas, official: words.some((word) => /^(?:ресми|официаль|official|primary)/u.test(word)),
    comparison: years.length > 1 || words.some((word) => /^(?:салыстыр|сравн|compar)/u.test(word)) }
}

function publicContext(text: string) {
  return text.normalize('NFKC').replace(/«[^»]*»|“[^”]*”|"[^"]*"/gu, ' ').split(/[;\n]+|[.!?]+\s+/u)
    .filter((part) => !privateClause.test(part)).join(' ')
}

// Compose outbound text from recognized public concepts and years only. The
// original message, proper names and identifiers never enter an automatic query.
export function publicResearchPlan(text: string, language: SearchLanguage, now = new Date()): PublicSearchPlan | undefined {
  if (localOnly.test(text.normalize('NFKC'))) return
  const scoped = publicContext(text)
  if (!researchIntent(scoped, now)) return
  const { facets, years, areas, official, comparison } = contextFor(scoped, now)
  if (!facets.some((item) => !isPublicRegion(item)) || (areas.length && !facets.some(isPublicRegion))) return
  const ordered = facets.slice(0, 7)
  const fallback: SearchLanguage = language === 'ru' ? 'en' : 'ru'
  const primary = queryFor(ordered, years, language)
  const alternate = queryFor(ordered, years, fallback)
  return { language, queries: [{ target: primary, language }, { target: alternate, language: fallback }],
    facets: ordered, years, terms: [], areas, official, comparison, scoped: true }
}

export const followupFocus = ['periods', 'requirements', 'risks', 'primary', 'comparison'] as const
export type FollowupFocus = typeof followupFocus[number]
export function followupPublicPlan(plan: PublicSearchPlan, focus: FollowupFocus, language: SearchLanguage): PublicSearchPlan {
  const labels = {
    periods: ['есепті кезең', 'отчётный период', 'reporting period'],
    requirements: ['талаптар құжаттар', 'требования документы', 'requirements documents'],
    risks: ['тәуекелдер шектеулер', 'риски ограничения', 'risks limitations'],
    primary: ['бастапқы дереккөз', 'первоисточник', 'primary source'],
    comparison: ['салыстырмалы көрсеткіштер', 'сопоставимые показатели', 'comparable indicators'],
  }
  const suffix = labels[focus][languageOrder.indexOf(language)]
  const original = plan.queries[0].target
  // Unknown topics retain only the exact text separately approved by the owner.
  const target = plan.facets.some((facet) => !isPublicRegion(facet))
    ? queryFor(plan.facets, plan.years, language, suffix)
    : original.length + suffix.length + 1 <= 140 ? original + ' ' + suffix : original
  return { ...plan, language, queries: [{ target, language }] }
}

export function reviewedResearchPlan(query: string, language: SearchLanguage, question: string, now = new Date()): PublicSearchPlan {
  const base = contextFor(query, now)
  const context = contextFor(publicContext(question), now)
  const facets = [...new Set([...base.facets, ...context.facets])].slice(0, 9)
  const years = [...new Set([...base.years, ...context.years])].slice(0, 4)
  const terms = [...new Set(base.words.filter((word) => word.length >= 4 && !ignoredTerms.test(word)))].slice(0, 12)
  const fallback: SearchLanguage = language === 'ru' ? 'en' : 'ru'
  // Refinements are limited to public labels from the approved terms. The
  // accompanying chat message can rank results but cannot add outbound terms.
  const alternative = base.facets.length ? queryFor(base.facets, base.years, fallback) : ''
  return { language, queries: [{ target: query, language }, ...(alternative && alternative !== query
    ? [{ target: alternative, language: fallback }] : [])], facets, years, terms, areas: base.areas,
  official: base.official || context.official, comparison: base.comparison || context.comparison, scoped: false }
}
