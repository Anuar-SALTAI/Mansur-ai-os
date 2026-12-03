export const memoryCategories = ['profile', 'preferences', 'episodes', 'projects', 'facts', 'plans'] as const
export type MemoryCategory = typeof memoryCategories[number]

export const projectFields = ['goal', 'stage', 'completed', 'decisions', 'next', 'issues'] as const
export type ProjectDetails = Record<typeof projectFields[number], string>

export const memoryTitleLimit = 100
export const memoryTextLimit = 1200
export const projectFieldLimit = 240

export type MemorySource = { kind: 'manual' | 'onboarding' } | { kind: 'conversation'; conversationId: string; turnId?: string }
  | { kind: 'research'; conversationId: string; turnId: string; url: string; retrievedAt: number; publishedAt?: string }
export type MemoryDraft = {
  category: MemoryCategory
  title: string
  text: string
  project?: ProjectDetails
  status: 'confirmed' | 'archived'
  cloudAllowed: boolean
}
export type MemoryEntry = MemoryDraft & {
  id: string
  revision: number
  source: MemorySource
  createdAt: number
  updatedAt: number
  concept?: string
  expiresAt?: number
}
export type MemoryPolicy = { enabled: boolean; cloudAllowed: boolean; capture?: Exclude<MemoryCaptureMode, 'off'>; speechAllowed?: boolean }
export type MemoryPage = {
  entries: MemoryEntry[]
  total: number
  counts: Record<MemoryCategory, number>
  policy: MemoryPolicy
  dialogueEnabled?: boolean
  proposals?: MemoryProposal[]
}
export type MemoryCommand =
  | { kind: 'remember'; text?: string }
  | { kind: 'recall'; category?: MemoryCategory; previous?: boolean }
  | { kind: 'edit' | 'forget' }

export type MemoryPreview = {
  command: MemoryCommand['kind']
  category?: MemoryCategory
  text?: string
  title?: string
  source?: MemorySource
  recent?: { id: string; title: string | null; updatedAt: number }[]
}

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return memoryCategories.some((category) => category === value)
}

export function parseMemoryCommand(input: string): MemoryCommand | undefined {
  const text = input.trim().normalize('NFC').replace(/^(?:мансур|мансұр)[, ]+\s*/iu, '').trim()
  const phrase = text.replace(/[.!?…]+$/u, '').trim().toLocaleLowerCase('ru').replace(/\s+/gu, ' ')
  if (/^(?:осыны есте сақта|мұны есте сақта|осы ақпаратты (?:есте сақта|сақта)|запомни (?:это|эту информацию|этот факт)|сохрани это в памяти)$/u.test(phrase)) return { kind: 'remember' }
  if (/^(?:мен туралы не білесің|мен жайлы не білесің|что ты (?:знаешь|помнишь) обо мне)$/u.test(phrase)) return { kind: 'recall', category: 'profile' }
  if (/^(?:(?:біздің )?жобаларымызды еске түсірші|жобаларым туралы не білесің|вспомни (?:наши |мои )?проекты|что мы делали по проектам)$/u.test(phrase)) return { kind: 'recall', category: 'projects' }
  if (/^(?:(?:өткенде|өткен жолы) не туралы сөйлестік|о ч[её]м (?:мы )?говорили в прошлый раз|вспомни прошлые разговоры)$/u.test(phrase)) return { kind: 'recall', category: 'episodes', previous: true }
  if (/^(?:осы мәліметті (?:өзгерт|түзет)|осы ақпаратты өзгерт|(?:измени|обнови|исправь) (?:эту (?:информацию|запись)|этот факт))$/u.test(phrase)) return { kind: 'edit' }
  if (/^(?:осы ақпаратты ұмыт|осы мәліметті ұмыт|забудь (?:это|этот факт|эту информацию)|удали эту запись из памяти)$/u.test(phrase)) return { kind: 'forget' }
  const note = (/^(?:запомни|сохрани в памяти|есте сақта)\s*[:,]\s*(.+)$/isu.exec(text)?.[1] ??
    /^(?:запомни|есте сақта)\s+([^?\n]+)$/iu.exec(text)?.[1])?.trim()
  if (note) return { kind: 'remember', text: note }
}

export const onboardingLimit = 12_000
export const memoryCaptureModes = ['off', 'review', 'auto'] as const
export type MemoryCaptureMode = typeof memoryCaptureModes[number]
export type MemoryProposal = {
  id: string
  batchId?: string
  concept?: string
  draft: MemoryDraft
  evidence: string
  source: MemorySource
  createdAt: number
  expiresAt?: number
  target?: { id: string; revision: number }
  before?: MemoryDraft
  sensitive: boolean
  conflict: boolean
}
export type MemoryActivity = { proposed: number; saved: number; batchId?: string }
export type MemoryRevision = { revision: number; changedAt: number; source: MemorySource; draft: MemoryDraft }

export type MemoryQuestion = { category: MemoryCategory; concept?: string; query?: string; previous?: boolean; interests?: true }

export function referencesOwnInterests(text: string) {
  return !/[«»"`]/u.test(text) && /(?:^|\s)(?:мо(?:й|я|ё|е|и|их|им|ими|ю)|у меня|менің|маған|мен нені|мен неге|мен немен)(?=\s|$)/iu.test(text) &&
    /(?:интерес|увлеч|хобби|люблю|қызығ|әуес|ұнат|бос уақыт)/iu.test(text)
}

export function memoryQuestion(input: string): MemoryQuestion | undefined {
  const text = input.trim().normalize('NFC').toLocaleLowerCase('ru').replace(/^(?:мансур|мансұр)[, ]+\s*/u, '')
  if (/[«»"`]/u.test(text)) return undefined
  const command = parseMemoryCommand(text)
  if (command?.kind === 'recall' && command.category) return { category: command.category, previous: command.previous }
  if (/[.!?…]\s+\S|[\r\n;]/u.test(text)) return undefined
  if (/(?:мой|любимый|предпочитаю|менің|ұнататын|сүйікті)/u.test(text) &&
    /(?:какой|какая|что|қандай|қайсы)/u.test(text)) {
    if (/цвет|түсім|түс\b/u.test(text)) return { category: 'preferences', concept: 'preference.color' }
    if (/напит|сусын|ішем/u.test(text)) return { category: 'preferences', concept: 'preference.drink' }
    if (/тіл|язык/u.test(text)) return { category: 'preferences', concept: 'preference.language' }
  }
  if (referencesOwnInterests(text) &&
    /(?:^|\s)(?:какие|каково|чем|что|расскажи|қандай|немен|неге|нені|не)(?=\s|[?.!]|$)/u.test(text)) {
    return { category: 'preferences', interests: true, query: text }
  }
  if (/^(?:где я живу|қайда тұрамын|мен қайда тұрамын)(?:[?.!])?$/u.test(text)) return { category: 'profile', concept: 'profile.place' }
  if (/^(?:как меня зовут|менің атым кім|атым кім)(?:[?.!])?$/u.test(text)) return { category: 'profile', concept: 'profile.name' }
  if (/(?:проект|жоба)/u.test(text) &&
    /(?:каком этапе|какой (?:этап|статус)|где мы остановились|на какой стадии|қай (?:кезең|саты)|қандай кезең|қай жерде тоқтадық)/u.test(text)) {
    return { category: 'projects', query: text }
  }
}
