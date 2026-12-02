import { speechThresholds } from './handsFree.ts'
import type { SpeechSensitivity } from '../../shared/voice.ts'

export function suggestSensitivity(noise: number, speech: number, peak: number): SpeechSensitivity | undefined {
  if (peak >= 0.98 || speech < noise * 2) return undefined
  return (['normal', 'high', 'low'] as const).find((mode) => {
    const threshold = speechThresholds[mode]
    return noise < threshold * 0.65 && speech >= threshold * 1.5
  })
}
