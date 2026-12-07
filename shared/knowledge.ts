export const documentByteLimit = 2 * 1024 * 1024
export const documentTextLimit = 300_000
export const documentPageLimit = 160
export const documentSectionLimit = 500
export const documentMimes = ['text/html', 'application/xhtml+xml', 'text/plain', 'application/pdf'] as const
export type DocumentMime = typeof documentMimes[number]
export type ReadProblem = 'http' | 'timeout' | 'network' | 'blocked' | 'format' | 'size' | 'text' | 'incomplete'
export type ReadFailure = { target?: string; reason: ReadProblem; status?: number }
export type Passage = { number: number; heading?: string; page?: number; anchor?: string; text: string; links: { title: string; url: string }[] }
export type DocumentInfo = {
  id: string; title: string; url?: string; origin: 'publisher' | 'public' | 'import'; format: DocumentMime;
  readAt: number; published?: string; revised?: string; effective?: string; fingerprint: string;
  revisionCheck?: { state: 'same' | 'changed' | 'dated_change'; comparedAt: number };
  coverage: 'extracted' | 'partial'; sections: number; pages?: number; task?: string;
}
export type MaterialDraft = { title: string; text: string; sections: number[]; material?: string }
export type DocumentView = { document: DocumentInfo; passages: Passage[]; draft: MaterialDraft; next?: number }
