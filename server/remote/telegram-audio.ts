import { SAMPLE_RATE, WAV_HEADER_BYTES } from '../../shared/voice.ts'
import { duration } from '../voice/audio.ts'
import { opusRate, unpackTelegramOpus } from './telegram-ogg.ts'
import { TelegramVoiceFailure, telegramNoEosWarning, voiceStage, type TelegramVoiceAudit } from './telegram-voice-diagnostics.ts'

export { telegramVoiceLimit } from './telegram-ogg.ts'

export async function telegramWav(bytes: Buffer, signal: AbortSignal, audit?: TelegramVoiceAudit,
  source?: { verifiedSize?: number; durationSeconds: number }) {
  const audio = await voiceStage('ogg', signal, audit, () => {
    const audio = unpackTelegramOpus(bytes)
    // With no EOS, a valid prefix ending on a page boundary also parses cleanly.
    if (!audio.hasEos && source) {
      const failure = source.verifiedSize !== bytes.length ? 'ogg_eos_unverified' :
        Math.abs(audio.playable - source.durationSeconds * opusRate) >= opusRate ? 'ogg_duration_mismatch' : undefined
      if (failure) {
        audio.release()
        throw new TelegramVoiceFailure('ogg', failure)
      }
    }
    return audio
  })
  try {
    const decoder = await voiceStage('decoder', signal, audit, async () => {
      const { OpusDecoder } = await import('opus-decoder')
      const decoder = new OpusDecoder({ channels: audio.channels })
      await decoder.ready
      return decoder
    })
    try {
      const result = await voiceStage('decode', signal, audit, () => {
        const decoded = decoder.decodeFrames(audio.packets)
        const { channelData, samplesDecoded, sampleRate, errors } = decoded
        if (errors.length || sampleRate !== opusRate || samplesDecoded !== audio.total ||
          channelData.length !== audio.channels || channelData.some((samples) => samples.length !== samplesDecoded)) {
          channelData.forEach((data) => data.fill(0))
          throw new TelegramVoiceFailure('decode', errors.length ? 'opus_frame_invalid' : 'opus_decode_shape')
        }
        return decoded
      })
      try {
        const wav = await voiceStage('wav', signal, audit, () => {
          const wav = pcmWav(result.channelData, Math.floor(audio.playable / 3), audio.preSkip, 10 ** (audio.gain / 5120))
          duration(wav)
          return wav
        })
        if (!audio.hasEos) audit?.('ogg', telegramNoEosWarning)
        return wav
      } finally { result.channelData.forEach((data) => data.fill(0)) }
    } finally { decoder.free() }
  } finally { audio.release() }
}

function pcmWav(channelData: Float32Array[], frames: number, preSkip: number, gain: number) {
  const wav = Buffer.alloc(WAV_HEADER_BYTES + frames * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(SAMPLE_RATE, 24)
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(frames * 2, 40)
  for (let i = 0; i < frames; i++) {
    const at = preSkip + i * 3
    let sum = 0
    for (const samples of channelData) sum += samples[at] + 2 * samples[at + 1] + samples[at + 2]
    const sample = sum * gain / (4 * channelData.length)
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), WAV_HEADER_BYTES + i * 2)
  }
  return wav
}
