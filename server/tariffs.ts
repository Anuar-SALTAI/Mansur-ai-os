import type { Usage } from '../shared/protocol.ts'

export type Tariff = Readonly<{
  version: string
  effectiveFrom: string
  input: number
  cached: number
  cacheWrite30m: number
  cacheWrite12h: number
  output: number
  contextWindow: number
  maxOutputTokens: number
}>

// Standard, global endpoint. Rates are nanodollars per token.
// https://developers.openai.com/api/docs/pricing
export const tariffs: Readonly<Record<string, readonly Tariff[]>> = {
  'gpt-6-luna': [{
    version: 'openai-luna-standard-2026-11-30', effectiveFrom: '2026-11-30',
    input: 100, cached: 10, cacheWrite30m: 125, cacheWrite12h: 250, output: 500,
    contextWindow: 1_050_000, maxOutputTokens: 128_000,
  }],
  'gpt-6.1-terra': [{
    version: 'openai-terra-standard-2026-11-30', effectiveFrom: '2026-11-30',
    input: 1_000, cached: 50, cacheWrite30m: 1_250, cacheWrite12h: 2_500, output: 5_000,
    contextWindow: 1_050_000, maxOutputTokens: 128_000,
  }],
}

export const MAX_CLOUD_INPUT_TOKENS = 24_000
export const NANOS_PER_CENT = 10_000_000

export function currentTariff(model: string, now: number) {
  const day = new Date(now).toISOString().slice(0, 10)
  return Object.hasOwn(tariffs, model) ? tariffs[model].findLast((rate) => rate.effectiveFrom <= day) : undefined
}

export function outputTokenLimit(tariff: Tariff, input: number, requested: number) {
  return Math.max(0, Math.min(tariff.maxOutputTokens, tariff.contextWindow - input, requested))
}

export function maximumCost(tariff: Tariff, input: number, outputLimit: number) {
  return input * Math.max(tariff.input, tariff.cached, tariff.cacheWrite30m, tariff.cacheWrite12h)
    + outputLimit * tariff.output
}

export function usageCost(tariff: Tariff, usage: Usage, inputLimit: number, outputLimit: number) {
  const counts = Object.values(usage)
  const normalInput = usage.input - usage.cached - usage.cacheWrite30m - usage.cacheWrite12h
  if (counts.some((n) => !Number.isSafeInteger(n) || n < 0) ||
      normalInput < 0 || usage.reasoning > usage.output ||
      usage.input > inputLimit || usage.output > outputLimit) return undefined
  return normalInput * tariff.input + usage.cached * tariff.cached +
    usage.cacheWrite30m * tariff.cacheWrite30m + usage.cacheWrite12h * tariff.cacheWrite12h + usage.output * tariff.output
}
