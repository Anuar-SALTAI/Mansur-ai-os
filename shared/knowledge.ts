import type { LearningScope } from './learning.ts'

export const documentByteLimit = 2 * 1024 * 1024
export const documentTextLimit = 300_000
export const documentPageLimit = 160
export const documentSectionLimit = 500
export const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const documentMimes = ['text/html', 'application/xhtml+xml', 'text/plain', 'application/pdf', docxMime, 'application/json'] as const
export type DocumentMime = typeof documentMimes[number]
export type ReadProblem = 'http' | 'timeout' | 'network' | 'blocked' | 'format' | 'size' | 'text' | 'incomplete' |
  'javascript' | 'render_unavailable' | 'identity' | 'metadata_only'
export type ReadFailure = { target?: string; reason: ReadProblem; status?: number }
export type SourceFallback = { urls: string[]; identifier: string; revised?: string; effective?: string }
export type Passage = { number: number; heading?: string; page?: number; anchor?: string; scopes?: LearningScope[]; text: string; links: { title: string; url: string }[] }
export type DocumentInfo = {
  id: string; title: string; url?: string; origin: 'publisher' | 'public' | 'import'; format: DocumentMime;
  readAt: number; published?: string; revised?: string; effective?: string; fingerprint: string;
  revisionCheck?: { state: 'same' | 'changed' | 'dated_change'; comparedAt: number };
  reader?: 'static' | 'browser' | 'api' | 'file'; fallback?: { original: string; identifier: string; edition: 'different' | 'unconfirmed' | 'declared_match';
    reference?: {revised?: string; effective?: string; source?: string} };
  coverage: 'extracted' | 'partial'; sections: number; pages?: number; task?: string;
}
export type MaterialDraft = { title: string; text: string; sections: number[]; material?: string;
  study?: { scanned: number; topics: number; represented: number; review: 'matched' | 'limited';
    references: { number: number; heading?: string; page?: number; url?: string; quote: string }[] } }
export type DocumentView = { document: DocumentInfo; passages: Passage[]; draft: MaterialDraft; next?: number }

// Exact URLs are exposed in the approval form. A metadata card only confirms identity and dated observations.
const procurementSources = {
  identifier:'106-VIII', registration:'198415',
  urls:['https://old.adilet.zan.kz/rus/docs/Z2400000106','https://old.adilet.zan.kz/kaz/docs/Z2400000106',
    'https://zan.gov.kz/api/documents/198415/rus/meta'],
}
export function suggestedAlternatives(value: string) {
  const url = /^https:\/\/(?:old\.)?adilet\.zan\.kz\/(?:rus|kaz)\/docs\/Z2400000106\/?$/iu.test(value) ? value : undefined
  if (url) return { identifier:procurementSources.identifier,urls:procurementSources.urls.filter((item)=>item!==url) }
}
export function isMetadataCard(url: string) { return url===procurementSources.urls[2] }
