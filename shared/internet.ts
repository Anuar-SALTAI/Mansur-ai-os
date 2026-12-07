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
  document?: { revised?: string; effective?: string; coverage: 'extracted' | 'partial'; inspected: number; sections: number;
    edition?: 'different' | 'unconfirmed' | 'declared_match' }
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

export function researchLink(value: string): URL | undefined {
  if (value.length > researchTargetLimit || /[\p{Cc}\s\\]/u.test(value)) return
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return
    url.hash = ''
    return url
  } catch { return undefined }
}
