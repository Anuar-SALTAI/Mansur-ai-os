import type { AgentPhase } from '../../shared/agents.ts'
import { CoreError } from '../errors.ts'

type Schema =
  | { type: 'string'; minLength?: number; maxLength: number }
  | { type: 'boolean' | 'null' }
  | { type: 'integer' | 'number'; minimum: number; maximum: number }
  | { type: 'array'; items: Schema; maxItems: number }
  | { type: 'object'; properties: Record<string, Schema>; required: readonly string[]; additionalProperties: false }
  | { anyOf: readonly Schema[] }

type Value<S> =
  S extends { type: 'string' } ? string :
  S extends { type: 'boolean' } ? boolean :
  S extends { type: 'null' } ? null :
  S extends { type: 'integer' | 'number' } ? number :
  S extends { type: 'array'; items: infer I } ? Value<I>[] :
  S extends { type: 'object'; properties: infer P } ? { [K in keyof P]: Value<P[K]> } :
  S extends { anyOf: readonly (infer A)[] } ? Value<A> : never

export const object = <P extends Record<string, Schema>>(properties: P) => ({
  type: 'object' as const, properties, required: Object.keys(properties), additionalProperties: false as const,
})
export const string = (maxLength: number, minLength = 0) => ({ type: 'string' as const, minLength, maxLength })
const optionalText = (maxLength: number) => ({ anyOf: [string(maxLength), { type: 'null' }] as const })
const nullable = <S extends Schema>(schema: S) => ({ anyOf: [schema, { type: 'null' }] as const })
export const flag = { type: 'boolean' } as const
const integer = (minimum: number, maximum: number) => ({ type: 'integer' as const, minimum, maximum })
export const array = <I extends Schema>(items: I, maxItems: number) => ({ type: 'array' as const, items, maxItems })
const claimId = integer(1, 1024)
const claims = object({ claims: array(object({ id: claimId, quote: string(320, 12) }), 8) })
const schemas = {
  plan: object({ summary: string(500, 1), web: flag, memory: flag, needsOwner: flag, newRole: optionalText(300) }),
  research: claims,
  review: object({ reject: array(integer(0, 7), 8), concerns: string(600), disputed: flag, insufficient: flag,
    followup: nullable(object({ reason: string(280, 1), focus: string(16, 1), language: string(2, 2) })),
    calculation: nullable(object({ left: string(32, 1), right: string(32, 1), result: string(32, 1), operation: integer(0, 2) })),
  }),
  refine: claims,
  report: object({ order: array(claimId, 8), findings: array(object({
    heading: string(100, 1), detail: string(320, 1), refs: array(claimId, 4),
  }), 4), steps: array(string(200, 1), 5), risks: array(string(200, 1), 4), needsOwner: flag,
    recommendation: optionalText(450) }),
} satisfies Record<AgentPhase, Schema>

export const phaseOutputTokens: Readonly<Record<AgentPhase, number>> = {
  plan: 768, research: 1536, review: 1024, refine: 1536, report: 2048,
}

export function stageFormat(phase: AgentPhase) {
  return { name: 'mansur_' + phase + (phase === 'review' ? '_v2' : '_v1'), schema: schemas[phase] }
}

function matches(schema: Schema, value: unknown): boolean {
  if ('anyOf' in schema) return schema.anyOf.some((choice) => matches(choice, value))
  switch (schema.type) {
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    case 'number': return typeof value === 'number' && Number.isFinite(value) && value >= schema.minimum && value <= schema.maximum
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum
    case 'string': {
      if (typeof value !== 'string') return false
      const length = Array.from(value).length
      return length >= (schema.minLength ?? 0) && length <= schema.maxLength
    }
    case 'array': return Array.isArray(value) && value.length <= schema.maxItems && value.every((item) => matches(schema.items, item))
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const record = value as Record<string, unknown>
      return Object.keys(record).length === schema.required.length &&
        schema.required.every((key) => Object.hasOwn(record, key) && matches(schema.properties[key], record[key]))
    }
  }
}

export function readStructured<S extends Schema>(schema: S, text: string): Value<S> {
  const trimmed = text.trim()
  if (!trimmed) throw new CoreError('provider_empty')
  // Accept only a single enclosing Markdown fence. Repair adds no provider calls
  // and never extracts a substring from a partial response or explanatory prose.
  const payload = /^```(?:json)?[^\S\r\n]*\r?\n([\s\S]+?)\r?\n```$/iu.exec(trimmed)?.[1] ?? trimmed
  let value: unknown
  try { value = JSON.parse(payload) } catch { throw new CoreError('provider_json_invalid') }
  if (!matches(schema, value)) throw new CoreError('provider_schema_invalid')
  return value as Value<S>
}

export function readStage<P extends AgentPhase>(phase: P, text: string): Value<(typeof schemas)[P]> {
  return readStructured(schemas[phase], text)
}
