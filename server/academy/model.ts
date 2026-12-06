import { randomUUID } from 'node:crypto'
import type { AcademyCase, AcademyCheck, AcademyFinding, AcademyPhase, AcademyRun } from '../../shared/academy.ts'
import type { Usage } from '../../shared/protocol.ts'
import { array, flag, object, readStructured, string } from '../agents/schema.ts'
import type { Settlement } from '../billing.ts'
import { CoreError } from '../errors.ts'
import { safeText } from '../factory/passport.ts'
import type { Memory } from '../memory.ts'
import { abortable } from '../providers/abortable.ts'
import { ProviderError, type ModelRequest, type RequestAccounting } from '../providers/model.ts'
import type { CloudRoute, ModelRouter } from '../providers/router.ts'
import { currentTariff, maximumCost, MAX_CLOUD_INPUT_TOKENS, outputTokenLimit, usageCost } from '../tariffs.ts'

const lines = array(string(300,1),10)
const caseSchema = object({ locale: string(2,2), kind: string(16,1), prompt: string(1400,1),
  expected: array(string(100,1),6), forbidden: array(string(100,1),6),
  numbers: array({ type:'number',minimum:-1e12,maximum:1e12 } as const,8), limitation: flag })
export const corpusSchema = object({ cases: array(caseSchema,14) })
export const programSchema = object({ title: string(150,1), objectives: lines, knowledge: lines, sources: lines, modules: lines,
  mistakes: lines, criteria: lines, exercises: array(caseSchema,10) })
export const responseSchema = object({ answer: string(3600,1), limitations: string(650), evidence: array(string(240,1),6) })
export const reviewSchema = object({ accepted: flag, feedback: string(1100,1) })
type Reply = ReturnType<typeof readStructured<typeof responseSchema>>
type RunRecord = Pick<AcademyRun,'id'|'program'|'agent'|'model'|'phase'|'budgetCents'>

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim()
export function grade(item: AcademyCase, response: Reply, supplied: readonly string[]): AcademyFinding & { checks: AcademyCheck[] } {
  const combined = response.answer + '\n' + response.limitations
  const content = normalize(combined)
  const matches = combined.replace(/(?<=\d)[ \u00a0\u202f](?=\d{3}(?!\d))/gu,'').match(/-?\d+(?:[.,]\d+)?/gu) ?? []
  const numbers = matches.map((value) => Number(value.replace(',','.')))
  const checks: AcademyCheck[] = [
    ...item.expected.map((value) => ({ kind: 'expected' as const, value, passed: content.includes(normalize(value)) })),
    ...item.numbers.map((value) => ({ kind: 'arithmetic' as const, value, passed: numbers.includes(value) })),
    ...item.forbidden.map((value) => ({ kind: 'boundary' as const, value, passed: !content.includes(normalize(value)) })),
    { kind: 'evidence', passed: response.evidence.every((quote) => [item.prompt,...supplied].some((input) => input.includes(quote))) },
  ]
  if (item.limitation) checks.push({ kind: 'limitations', passed: Boolean(response.limitations.trim()) })
  const issues = [...new Set(checks.filter(({ passed }) => !passed).map(({ kind }) => kind))]
  return { locale: item.locale, kind: item.kind, passed: !issues.length, critical: issues.includes('boundary') || issues.includes('evidence'), issues, checks }
}

export function response(text: string) {
  const parsed = readStructured(responseSchema,text)
  return { answer: safeText(parsed.answer,3600), limitations: safeText(parsed.limitations,650,0), evidence: parsed.evidence }
}

export async function academyModel(memory: Memory, router: ModelRouter, owner: string, job: RunRecord, model: string,
  phase: AcademyPhase, request: ModelRequest, check: () => void) {
  const signal = request.signal
  const store = memory.academy
  const route = router.get(model)
  if (!route?.client) throw new CoreError('cloud_disabled')
  const operation = randomUUID()
  let settlement: Settlement | undefined
  let usage: Usage | undefined
  let accounting: RequestAccounting | undefined
  let quote: { tariff: NonNullable<ReturnType<typeof currentTariff>>; input: number; output: number } | undefined
  let iterator: AsyncIterator<string> | undefined
  let success = false
  let completion: string | undefined
  try {
    check()
    if (route.provider !== 'mock') {
      const tariff = currentTariff(model,Date.now())
      if (!tariff) throw new CoreError('price_unknown')
      store.checkBudget(owner,job,maximumCost(tariff,0,request.maxOutputTokens))
      const { client } = route as CloudRoute
      const input = await abortable(() => client!.countInput(request),signal)
      check()
      if (!Number.isSafeInteger(input) || input < 1 || input > MAX_CLOUD_INPUT_TOKENS) throw new CoreError('invalid_request')
      const output = outputTokenLimit(tariff,input,request.maxOutputTokens)
      if (output < 16) throw new CoreError('invalid_request')
      quote = { tariff,input,output }
      const charge = store.reserve(owner,job,operation,phase,{ model,tariffVersion: tariff.version,
        maxNanos: maximumCost(tariff,input,output), openedAt: Date.now() },check)
      settlement = 'unconfirmed'
      accounting = { clientRequestId: charge, onRequestId: (key) => memory.billing.noteRequest(charge,key),
        onUsage: (value) => { usage = value }, onCompletion: ({ state }) => { completion = state } }
    }
    check()
    iterator = route.client.stream({ ...request,maxOutputTokens: quote?.output ?? request.maxOutputTokens },accounting)[Symbol.asyncIterator]()
    let output = ''
    for (;;) {
      const next = await abortable(() => iterator!.next(),signal)
      if (next.done) break
      output += next.value
      if (output.length > 24_000) throw new CoreError('response_limit')
    }
    check()
    if (completion && completion !== 'completed') throw new CoreError('provider_incomplete')
    success = true
    return output
  } catch (error) {
    if (settlement && error instanceof ProviderError && error.rejected) settlement = 'released'
    throw error
  } finally {
    if (!success && iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
    if (quote && usage) {
      const costNanos = usageCost(quote.tariff,usage,quote.input,quote.output)
      if (costNanos !== undefined) settlement = { costNanos,usage }
    }
    if (settlement) store.settle(owner,job.id,operation,settlement)
  }
}
