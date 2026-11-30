import type { VoiceStage } from '../../shared/voice.ts'
import type { Reservation } from '../billing.ts'

export const openaiNanosPerSecond = 75_000
export const azureRegion = 'eastus'

export function azureRate(value: string | undefined) {
  if (!value || !/^\d{1,3}(?:\.\d{1,3})?$/.test(value)) return undefined
  const nanos = Math.round(Number(value) * 1_000)
  return nanos >= 15_000 ? nanos : undefined
}

export function voiceReservation(stage: VoiceStage, group: string, maxNanos: number, tariffVersion: string): Reservation {
  return { stage, group, maxNanos, tariffVersion, openedAt: Date.now(),
    model: stage === 'stt' ? 'gpt-transcribe' : 'azure-neural-eastus' }
}
