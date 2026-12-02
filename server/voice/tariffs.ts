import type { VoiceStage } from '../../shared/voice.ts'
import { CoreError } from '../errors.ts'
import type { Reservation } from '../billing.ts'

export const openaiNanosPerSecond = 75_000
export const azureRegion = 'eastus'

export function azureRate(value: string | undefined) {
  if (!value || !/^\d{1,3}(?:\.\d{1,3})?$/.test(value)) return undefined
  const nanos = Math.round(Number(value) * 1_000)
  return nanos >= 15_000 ? nanos : undefined
}

export function voiceReservation(stage: VoiceStage, group: string, maxNanos: number, tariffVersion: string, model?: string): Reservation {
  if (!Number.isSafeInteger(maxNanos) || maxNanos <= 0) throw new CoreError('price_unknown')
  return { stage, group, maxNanos, tariffVersion, openedAt: Date.now(),
    model: model ?? (stage === 'stt' ? 'gpt-transcribe' : 'azure-neural-eastus') }
}

// Explicit owner-approved conservative USD ceilings, not actual invoice amounts.
export function hourlyRate(value: string | undefined) {
  if (!value || !/^\d{1,3}(?:\.\d{1,3})?$/.test(value)) return undefined
  const rate = Number(value)
  return rate >= 1 ? Math.ceil(rate * 1e9 / 3600) : undefined
}
export function elevenCharacterRate(value: string | undefined) {
  if (!value || !/^\d{1,4}(?:\.\d{1,3})?$/.test(value)) return undefined
  return Number(value) >= 200 ? Math.ceil(Number(value) * 1000) : undefined
}
