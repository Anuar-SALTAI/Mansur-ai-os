import type { Locale } from './protocol.ts'

export const SAMPLE_RATE = 16_000
export const MAX_RECORD_SECONDS = 25
export const WAV_HEADER_BYTES = 44
export const MAX_RECORD_BYTES = WAV_HEADER_BYTES + MAX_RECORD_SECONDS * SAMPLE_RATE * 2

export const maleVoices = ['kk-KZ-DauletNeural', 'ru-RU-DmitryNeural'] as const
export type MaleVoice = typeof maleVoices[number]
export type VoiceLanguage = 'auto' | Locale
export const speechSensitivities = ['high', 'normal', 'low'] as const
export type SpeechSensitivity = typeof speechSensitivities[number]
export type VoiceStage = 'stt' | 'tts'
export type ChargeStage = 'text' | VoiceStage
export type VoiceSettings = {
  enabled: boolean
  device: string
  language: VoiceLanguage
  stt: 'mock' | 'openai' | 'azure' | 'elevenlabs'
  tts: 'mock' | 'azure' | 'elevenlabs'
  voice: 'auto' | MaleVoice
  autoplay: boolean
  sensitivity: SpeechSensitivity
  autoGain: boolean
  noiseSuppression: boolean
  speed: number
  volume: number
  audioConsent: boolean
  synthesisConsent: boolean
  azureAudioConsent: boolean
  elevenAudioConsent: boolean
  elevenSynthesisConsent: boolean
}
export const defaultVoice: VoiceSettings = {
  enabled: false, device: '', language: 'auto', stt: 'mock', tts: 'mock', voice: 'auto',
  autoplay: false, sensitivity: 'normal', autoGain: true, noiseSuppression: true, speed: 1, volume: 0.8, audioConsent: false, synthesisConsent: false,
  azureAudioConsent: false, elevenAudioConsent: false, elevenSynthesisConsent: false,
}
export type VoiceReport = {
  settings: VoiceSettings
  available: { openai: boolean; azure: boolean; azureStt: boolean; elevenStt: boolean; elevenTts: boolean }
  costs: Record<ChargeStage, {
    day: number; month: number; reserved: number
    confirmedDay: number; confirmedMonth: number
    estimatedDay: number; estimatedMonth: number
  }>
}
export function sttConsent(s: VoiceSettings) {
  return s.stt === 'mock' || (s.stt === 'openai' ? s.audioConsent : s.stt === 'azure' ? s.azureAudioConsent : s.elevenAudioConsent)
}
export function ttsConsent(s: VoiceSettings) {
  return s.tts === 'mock' || (s.tts === 'azure' ? s.synthesisConsent : s.elevenSynthesisConsent)
}
export type Transcribed = { session: string; text: string; languages: Locale[] }

export function pcmWave(samples: Int16Array) {
  const wav = new ArrayBuffer(WAV_HEADER_BYTES + samples.length * 2)
  const view = new DataView(wav)
  const set = (start: number, tag: string) => {
    for (const [offset, letter] of Array.from(tag).entries()) view.setUint8(start + offset, letter.charCodeAt(0))
  }
  set(0, 'RIFF')
  view.setUint32(4, wav.byteLength - 8, true)
  set(8, 'WAVE')
  set(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  set(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let index = 0; index < samples.length; index++) view.setInt16(WAV_HEADER_BYTES + index * 2, samples[index], true)
  return wav
}

// Only bounded browser timings may accompany an authorized voice turn.
export const voiceTimingKeys = ['sttMs', 'llmMs', 'firstTextMs', 'ttsMs', 'firstAudioMs'] as const
export type VoiceTiming = Partial<Record<typeof voiceTimingKeys[number], number>>

export function readVoiceTiming(value: unknown): VoiceTiming {
  const timing: VoiceTiming = {}
  if (!value || typeof value !== 'object') return timing
  for (const key of voiceTimingKeys) {
    if (!Object.hasOwn(value, key)) continue
    const ms = (value as Record<string, unknown>)[key]
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= 300_000) timing[key] = Math.round(ms)
  }
  return timing
}
