import { MAX_RECORD_SECONDS, SAMPLE_RATE, WAV_HEADER_BYTES } from '../../shared/voice.ts'
import { CoreError } from '../errors.ts'
import { duration } from '../voice/audio.ts'
import { voiceStage, type TelegramVoiceAudit } from './telegram-voice-diagnostics.ts'

export const telegramVoiceLimit = 384 * 1024
const opusRate = 48_000
const maximumSamples = opusRate * MAX_RECORD_SECONDS
const oggCrcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 24
  for (let bit = 0; bit < 8; bit++) crc = crc << 1 ^ (crc < 0 ? 0x04c11db7 : 0)
  return crc
})

function pageChecksum(bytes: Buffer, offset: number, end: number) {
  let crc = 0
  for (let i = offset; i < end; i++) {
    const byte = i >= offset + 22 && i < offset + 26 ? 0 : bytes[i]
    crc = crc << 8 ^ oggCrcTable[(crc >>> 24) ^ byte]
  }
  return crc >>> 0
}

function validateOgg(bytes: Buffer) {
  if (bytes.length > telegramVoiceLimit || bytes.length < 64) throw new CoreError('voice_length')
  let packet = 0
  let pageNumber = 0
  let offset = 0
  let serial: number | undefined
  let total = 0
  let head = 0
  let toc = 0
  let count = 0
  let ended = false
  let preSkip = 0
  let lengthSamples = 0
  let marker: { page: number; segment: number } | undefined
  while (offset < bytes.length) {
    if (ended || offset + 27 > bytes.length || bytes.toString('ascii', offset, offset + 4) !== 'OggS' || bytes[offset + 4] !== 0) throw new CoreError('voice_audio')
    const pages = bytes[offset + 26]
    const type = bytes[offset + 5]
    serial ??= bytes.readUInt32LE(offset + 14)
    if (bytes.readUInt32LE(offset + 14) !== serial || bytes.readUInt32LE(offset + 18) !== pageNumber++ ||
      !!(type & 1) !== !!head || type > 7 || !!(type & 2) !== (offset === 0)) throw new CoreError('voice_audio')
    const granule = bytes.readBigUInt64LE(offset + 6)
    if (granule > BigInt(maximumSamples + 5_760) && granule !== 0xffffffffffffffffn) throw new CoreError('voice_length')
    let data = offset + 27 + pages
    if (data > bytes.length) throw new CoreError('voice_audio')
    for (let index = offset + 27; index < offset + 27 + pages; index++) {
      const length = bytes[index]
      if (data + length > bytes.length) throw new CoreError('voice_audio')
      if (packet === 0 && (length !== 19 || bytes.toString('ascii', data, data + 8) !== 'OpusHead' || bytes[data + 8] !== 1 ||
        ![1, 2].includes(bytes[data + 9]) || bytes[data + 18] !== 0)) throw new CoreError('voice_audio')
      if (packet === 0) preSkip = bytes.readUInt16LE(data + 10)
      if (packet === 1 && head === 0 && (length < 8 || bytes.toString('ascii', data, data + 8) !== 'OpusTags')) throw new CoreError('voice_audio')
      if (packet >= 2 && head === 0) {
        if (length === 0) {
          // Telegram Android may write one empty packet as the end-of-stream
          // marker after flushing a full last PCM frame.
          if (!(type & 4) || index !== offset + 26 + pages || data !== bytes.length || packet < 3) throw new CoreError('voice_audio')
          marker = { page: offset, segment: index }
          continue
        }
        toc = bytes[data]
        const code = toc & 3
        count = code === 0 ? 1 : code === 3 ? (length >= 2 ? bytes[data + 1] & 63 : 0) : 2
      }
      head += length
      data += length
      if (length === 255) continue
      if (packet++ >= 2) {
        const config = toc >> 3
        const samples = config >= 16 ? 120 << (config & 3) : config >= 12 ? 480 << (config & 1) :
          [480, 960, 1920, 2880][config & 3]
        if (!count || count * samples > 5_760) throw new CoreError('voice_audio')
        total += count * samples
        if (total > maximumSamples + 5_760) throw new CoreError('voice_length')
      }
      head = 0
    }
    if (bytes.readUInt32LE(offset + 22) !== pageChecksum(bytes, offset, data)) throw new CoreError('voice_audio')
    ended = Boolean(type & 4)
    if (ended) lengthSamples = Number(granule) - preSkip
    offset = data
  }
  if (!ended || head || packet < 3) throw new CoreError('voice_audio')
  if (lengthSamples < 3 || lengthSamples > maximumSamples) throw new CoreError('voice_length')
  if (lengthSamples > total) throw new CoreError('voice_audio')
  return { lengthSamples, marker }
}

function normalizeTerminator(bytes: Buffer, marker: NonNullable<ReturnType<typeof validateOgg>['marker']>) {
  const { page, segment } = marker
  const out = Buffer.alloc(bytes.length - 1)
  bytes.copy(out, 0, 0, segment)
  bytes.copy(out, segment, segment + 1)
  out[page + 26]--
  out.writeUInt32LE(pageChecksum(out, page, out.length), page + 22)
  return out
}

export async function telegramWav(bytes: Buffer, signal: AbortSignal, audit?: TelegramVoiceAudit) {
  const { lengthSamples, marker } = await voiceStage('ogg', signal, audit, () => validateOgg(bytes))
  const input = marker ? normalizeTerminator(bytes, marker) : bytes
  try {
    const decoder = await voiceStage('decoder', signal, audit, async () => {
      const { OggOpusDecoder } = await import('ogg-opus-decoder')
      return new OggOpusDecoder()
    })
    try {
      const result = await voiceStage('decode', signal, audit, async () => {
        const decoded = await decoder.decodeFile(input)
        const { channelData, samplesDecoded, sampleRate, errors } = decoded
        if (errors.length || sampleRate !== opusRate || samplesDecoded > maximumSamples + 5_760 ||
          channelData.length < 1 || channelData.length > 2 || samplesDecoded < 3 ||
          channelData.some((samples) => samples.length !== samplesDecoded)) {
          channelData.forEach((data) => data.fill(0))
          throw new CoreError('voice_audio')
        }
        return decoded
      })
      try {
        return await voiceStage('wav', signal, audit, () => {
          const wav = pcmWav(result.channelData, Math.floor(Math.min(result.samplesDecoded, lengthSamples) / 3))
          duration(wav)
          return wav
        })
      } finally { result.channelData.forEach((data) => data.fill(0)) }
    } finally { decoder.free() }
  } finally {
    if (input !== bytes) input.fill(0)
  }
}

function pcmWav(channelData: Float32Array[], frames: number) {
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
    const at = i * 3
    let sum = 0
    for (const samples of channelData) sum += samples[at] + 2 * samples[at + 1] + samples[at + 2]
    const sample = sum / (4 * channelData.length)
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), WAV_HEADER_BYTES + i * 2)
  }
  return wav
}
