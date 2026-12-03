export const memoryCategories = ['profile', 'preferences', 'episodes', 'projects', 'facts', 'plans'] as const
export type MemoryCategory = typeof memoryCategories[number]

export const projectFields = ['goal', 'stage', 'completed', 'decisions', 'next', 'issues'] as const
export type ProjectDetails = Record<typeof projectFields[number], string>

export const memoryTitleLimit = 100
export const memoryTextLimit = 1200
export const projectFieldLimit = 240

export type MemorySource = { kind: 'manual' } | { kind: 'conversation'; conversationId: string; turnId?: string }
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
}
export type MemoryPolicy = { enabled: boolean; cloudAllowed: boolean }
export type MemoryPage = {
  entries: MemoryEntry[]
  total: number
  counts: Record<MemoryCategory, number>
  policy: MemoryPolicy
  dialogueEnabled?: boolean
}
export type MemoryCommand =
  | { kind: 'remember'; text?: string }
  | { kind: 'recall'; category?: MemoryCategory; previous?: boolean }
  | { kind: 'edit' | 'forget' }

export type MemoryPreview = {
  command: MemoryCommand['kind']
  category?: MemoryCategory
  text?: string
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
