import type { AgentPhase, StructuredIssue } from '../../shared/agents.ts'
import type { ErrorCode } from '../../shared/protocol.ts'
import { CoreError } from '../errors.ts'

export type Schema =
  | { type: 'string'; minLength?: number; maxLength: number }
  | { type: 'boolean' | 'null' }
  | { type: 'integer' | 'number'; minimum?: number; maximum?: number; enum?: readonly number[] }
  | { type: 'array'; items: Schema; minItems?: number; maxItems: number }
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
export const array = <I extends Schema>(items: I, maxItems: number, minItems?: number) =>
  ({ type: 'array' as const, items, maxItems, ...(minItems===undefined ? {} : {minItems}) })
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

export class StructuredError extends CoreError {
  readonly issue: StructuredIssue
  constructor(issue: StructuredIssue,code: ErrorCode='provider_schema_invalid') {
    super(code)
    this.issue=issue
  }
}

function describe(value: unknown) {
  if(value===null)return {type:'null'}
  if(Array.isArray(value))return {type:'array',size:value.length}
  if(typeof value==='object')return {type:'object',size:Object.keys(value).length}
  if(typeof value==='string')return {type:'string',size:Array.from(value).length}
  if(typeof value==='number' && Number.isSafeInteger(value))return {type:'integer'}
  return {type:typeof value}
}

function mismatch(schema: Schema,value: unknown,path='$'): StructuredIssue | undefined {
  const received=describe(value)
  if('anyOf' in schema){
    const alternatives=schema.anyOf.map((choice)=>mismatch(choice,value,path))
    if(alternatives.includes(undefined))return
    return alternatives.find((item)=>item?.reason!=='type') ??
      {path,reason:'type',expected:{type:schema.anyOf.map((entry)=>'type' in entry ? entry.type : 'union').join(' | ')},received}
  }
  const expected={type:schema.type}
  if(received.type!==schema.type && !(schema.type==='number' && received.type==='integer'))return {path,reason:'type',expected,received}
  if(schema.type==='number' || schema.type==='integer'){
    if(schema.enum && !schema.enum.includes(value as number))return {path,reason:'identifier',expected,received}
    if(!Number.isFinite(value) || (value as number)<(schema.minimum ?? -Infinity) || (value as number)>(schema.maximum ?? Infinity))
      return {path,reason:'value',expected:{...expected,min:schema.minimum,max:schema.maximum},received}
  }
  if(schema.type==='string' && (received.size!<(schema.minLength ?? 0) || received.size!>schema.maxLength))
    return {path,reason:'length',expected:{...expected,min:schema.minLength ?? 0,max:schema.maxLength},received}
  if(schema.type==='array'){
    const items=value as unknown[]
    if(items.length<(schema.minItems ?? 0) || items.length>schema.maxItems)
      return {path,reason:'count',expected:{...expected,min:schema.minItems ?? 0,max:schema.maxItems},received}
    for(const [index,item] of items.entries()){
      const issue=mismatch(schema.items,item,path+'['+index+']')
      if(issue)return issue
    }
  }
  if(schema.type==='object'){
    const record=value as Record<string,unknown>
    const size=Object.keys(record).length
    const dimensions={...expected,min:schema.required.length,max:schema.required.length}
    const missing=schema.required.find((key)=>!Object.hasOwn(record,key))
    if(missing!==undefined)return {path:path+'.'+missing,reason:'required',expected:{type:'type' in schema.properties[missing] ? schema.properties[missing].type : 'union'},received:{type:'missing'}}
    // The name of an unknown property can contain document text or a secret.
    if(size!==schema.required.length)return {path,reason:'extra',expected:dimensions,received}
    for(const key of schema.required){
      const issue=mismatch(schema.properties[key],record[key],path+'.'+key)
      if(issue)return issue
    }
  }
}

type JsonFrame={kind:'['|'{';schema?:Schema;path:string;index:number;keys:Set<string>;key?:string}

// JSON.parse discards all but the last value of a duplicate member. Scan only
// syntactically valid JSON, and report paths built from the expected schema.
function rejectDuplicates(payload: string,schema: Schema) {
  const frames: JsonFrame[]=[]
  const tokens=payload.match(/"(?:[^"\\]|\\[\s\S])*"|[{},:[\]]/gu) ?? []
  for(const [index,token] of tokens.entries()){
    const parent=frames.at(-1)
    if(token==='{' || token==='['){
      const key=parent?.key
      const known=parent?.schema && 'type' in parent.schema ? parent.schema : undefined
      const member=known?.type==='object' && key!==undefined && Object.hasOwn(known.properties,key) ? key : undefined
      frames.push({kind:token,keys:new Set(),index:0,
        schema:!parent ? schema : known?.type==='array' ? known.items : known?.type==='object' && member ? known.properties[member] : undefined,
        path:!parent ? '$' : parent.kind==='[' ? parent.path+'['+parent.index+']' : parent.path+(member ? '.'+member : '')})
    } else if(token==='}' || token===']')frames.pop()
    else if(token===',' && parent?.kind==='[')parent.index++
    else if(token.startsWith('"') && tokens[index+1]===':' && parent?.kind==='{'){
      const key=JSON.parse(token) as string
      const known=parent.schema && 'type' in parent.schema && parent.schema.type==='object' && Object.hasOwn(parent.schema.properties,key)
      if(parent.keys.has(key))throw new StructuredError({path:parent.path+(known ? '.'+key : ''),reason:'duplicate',
        expected:{type:'member',min:1,max:1},received:{type:'member',size:2}})
      parent.keys.add(key)
      parent.key=key
    }
  }
}

export function readStructured<S extends Schema>(schema: S,text: string,repairDelimiters=false): Value<S> {
  const trimmed=text.trim()
  if(!trimmed)throw new StructuredError({path:'$',reason:'empty',expected:{type:'object'},received:{type:'empty'}},'provider_empty')
  const enclosed=/^```(?:json)?[^\S\r\n]*\r?\n([\s\S]+?)\r?\n```$/iu.exec(trimmed)?.[1] ?? trimmed
  // The sole extra repair is a trailing delimiter immediately after a value.
  // Quoted text, identifiers, and missing fields are never modified.
  const payload=repairDelimiters ? enclosed.replace(/"(?:[^"\\]|\\[\s\S])*"|,\s*(?=[}\]])/gu,(token,offset:number)=>
    token.startsWith(',') && !/[{[,:]\s*$/u.test(enclosed.slice(0,offset)) ? '' : token) : enclosed
  let value:unknown
  try{value=JSON.parse(payload)}catch{
    throw new StructuredError({path:'$',reason:'json',expected:{type:'json'},received:{type:'invalid'}},'provider_json_invalid')
  }
  rejectDuplicates(payload,schema)
  const issue=mismatch(schema,value)
  if(issue)throw new StructuredError(issue)
  return value as Value<S>
}

export function readStage<P extends AgentPhase>(phase: P, text: string): Value<(typeof schemas)[P]> {
  return readStructured(schemas[phase], text)
}
