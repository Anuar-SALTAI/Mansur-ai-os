import { caseKinds, type AcademyCase, type MaterialInput, type MaterialRef, type ProgramContent } from '../../shared/academy.ts'
import type { Locale } from '../../shared/protocol.ts'
import { CoreError } from '../errors.ts'
import { cents, exact, record, safeText } from '../factory/passport.ts'

export function uuid(value: unknown) {
  if (typeof value !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(value)) throw new CoreError('invalid_request')
  return value
}

export function numberBetween(value: unknown, lower: number, upper: number) {
  const result = cents(value, upper)
  if (result < lower) throw new CoreError('invalid_request')
  return result
}

export function readLocale(value: unknown): Locale {
  if (value !== 'ru' && value !== 'kk') throw new CoreError('invalid_request')
  return value
}

function list<T>(value: unknown, read: (item: unknown) => T, min: number, max: number) {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new CoreError('invalid_request')
  return value.map(read)
}

const lines = (value: unknown) => list(value, (item) => safeText(item, 300), 1, 10)

export function day(value: unknown) {
  const text = safeText(value, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text) || !Number.isFinite(Date.parse(text)) || new Date(text).toISOString().slice(0, 10) !== text) {
    throw new CoreError('invalid_request')
  }
  return text
}

export const endOfDay = (date: string) => Date.parse(date) + 86_400_000

export function readCase(value: unknown): AcademyCase {
  const row = record(value)
  exact(row, ['locale','kind','prompt','expected','forbidden','numbers','limitation'])
  const kind = caseKinds.find((option) => option === row.kind)
  if (!kind || typeof row.limitation !== 'boolean') throw new CoreError('invalid_request')
  const prompt = safeText(row.prompt, 1400)
  const expected = list(row.expected, (item) => safeText(item, 100), 0, 6)
  const forbidden = list(row.forbidden, (item) => safeText(item, 100), 0, 6)
  const numbers = list(row.numbers, (item) => {
    if (typeof item !== 'number' || !Number.isFinite(item) || Math.abs(item) > 1e12) throw new CoreError('invalid_request')
    return item
  }, 0, 8)
  if ((!expected.length && !numbers.length && !row.limitation) || (kind === 'arithmetic' && !numbers.length) ||
    (kind === 'insufficient' && !row.limitation)) throw new CoreError('invalid_request')
  return { locale: readLocale(row.locale), kind, prompt, expected, forbidden, numbers, limitation: row.limitation }
}

export function readCorpus(value: unknown) {
  const cases = list(value, readCase, 10, 14)
  for (const locale of ['ru', 'kk'] as const) for (const kind of caseKinds) {
    if (!cases.some((item) => item.locale === locale && item.kind === kind)) throw new CoreError('invalid_request')
  }
  if (new Set(cases.map(({ prompt }) => prompt.normalize('NFKC').toLowerCase())).size !== cases.length) throw new CoreError('invalid_request')
  return cases
}

export function readProgram(value: unknown): ProgramContent {
  const row = record(value)
  exact(row, ['title','objectives','knowledge','sources','modules','mistakes','criteria','exercises'])
  return { title: safeText(row.title, 150), objectives: lines(row.objectives), knowledge: lines(row.knowledge),
    sources: lines(row.sources), modules: lines(row.modules), mistakes: lines(row.mistakes), criteria: lines(row.criteria),
    exercises: list(row.exercises, readCase, 2, 10) }
}

export function refs(value: unknown): MaterialRef[] {
  const material = list(value, (item) => {
    const row = record(item)
    exact(row, ['id','version'])
    return { id: uuid(row.id), version: numberBetween(row.version, 1, Number.MAX_SAFE_INTEGER) }
  }, 0, 8)
  if (new Set(material.map(({ id }) => id)).size !== material.length) throw new CoreError('invalid_request')
  return material
}

export function readMaterial(value: unknown): MaterialInput {
  const row = record(value)
  exact(row, ['title','source','edition','published','validUntil','specialization','category','cloud','text'])
  if (row.category !== 'synthetic' && row.category !== 'public' && row.category !== 'owner' || typeof row.cloud !== 'boolean') throw new CoreError('invalid_request')
  const published = day(row.published), validUntil = day(row.validUntil)
  if (published >= validUntil || Date.parse(published) > Date.now()) throw new CoreError('invalid_request')
  const source = safeText(row.source, 500)
  if (row.category === 'public') {
    let url: URL
    try { url = new URL(source) } catch { throw new CoreError('invalid_request') }
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.')) throw new CoreError('invalid_request')
  }
  return { title: safeText(row.title, 120), source, edition: safeText(row.edition, 120), published, validUntil,
    specialization: safeText(row.specialization, 220), category: row.category, cloud: row.cloud, text: safeText(row.text, 3200) }
}
