export const internetModes = ['off', 'confirm', 'auto'] as const
export const searchLanguages = ['kk', 'ru', 'en'] as const
export type InternetMode = typeof internetModes[number]
export type SearchLanguage = typeof searchLanguages[number]
export type InternetProvider = 'wikimedia' | 'brave'
export type ResearchProgress = 'search' | 'read' | 'analyze'

export type ResearchInput = {
  kind: 'search' | 'fetch'
  target: string
  language: SearchLanguage
  confirmed: boolean
}

export type ResearchSource = {
  url: string
  title: string
  retrievedAt: number
  publishedAt?: string
  official: boolean
  read: boolean
}

export type InternetSettings = {
  mode: InternetMode
  provider: InternetProvider
  availableProviders: InternetProvider[]
  braveRateNanos: number | null
  searchDayNanos: number
  searchMonthNanos: number
  searchReservedNanos: number
}

export const researchTargetLimit = 1000

export function readResearchInput(value: unknown): ResearchInput | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { kind, target, language, confirmed } = value as Record<string, unknown>
  if ((kind !== 'search' && kind !== 'fetch') || typeof target !== 'string' || !target.trim() || target.length > researchTargetLimit ||
    typeof language !== 'string' || !searchLanguages.some((item) => item === language) || typeof confirmed !== 'boolean') return
  return { kind, target: target.trim(), language: language as SearchLanguage, confirmed }
}

// Auto mode can look up only public, fixed topics. Free-form text uses the
// separate owner-reviewed search field, so pasting a private account is safe.
const publicTopics: { patterns: readonly RegExp[]; query: Record<SearchLanguage, string> }[] = [
  {
    patterns: [/^(?:какой сейчас|покажи актуальный) курс тенге[?.!]?$/iu, /^теңгенің қазіргі бағамы (?:қандай|қанша)[?.!]?$/iu,
      /^what is the current tenge exchange rate[?.!]?$/iu],
    query: { ru: 'Национальный Банк Казахстана официальные курсы валют', kk: 'Қазақстан Ұлттық Банкі ресми валюта бағамдары', en: 'National Bank Kazakhstan official exchange rates' },
  },
  {
    patterns: [/^(?:где|как) (?:найти|посмотреть) (?:действующее )?законодательство казахстана[?.!]?$/iu,
      /^қазақстанның заңнамасын қайдан көруге болады[?.!]?$/iu, /^where (?:can i|to) find (?:current )?kazakh(?:stan)? law[?.!]?$/iu],
    query: { ru: 'Әділет законодательство Казахстана', kk: 'Әділет Қазақстан Республикасының заңнамасы', en: 'Adilet legislation Republic of Kazakhstan' },
  },
  {
    patterns: [/^(?:каково|какое) (?:текущее )?население казахстана[?.!]?$/iu, /^қазақстан халқының саны қанша[?.!]?$/iu,
      /^what is the (?:current )?population of kazakhstan[?.!]?$/iu],
    query: { ru: 'Бюро национальной статистики Казахстан численность населения', kk: 'Қазақстан Ұлттық статистика бюросы халық саны', en: 'Kazakhstan Bureau of National Statistics population' },
  },
]

export function automaticResearch(text: string, locale: 'ru' | 'kk'): ResearchInput | undefined {
  const normalized = text.trim().normalize('NFKC').replace(/\s+/gu, ' ')
  const topic = publicTopics.find(({ patterns }) => patterns.some((pattern) => pattern.test(normalized)))
  return topic && { kind: 'search', target: topic.query[locale], language: locale, confirmed: false }
}

export function researchLink(value: string): URL | undefined {
  if (value.length > researchTargetLimit || /[\p{Cc}\s\\]/u.test(value)) return
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return
    url.hash = ''
    return url
  } catch { return undefined }
}
