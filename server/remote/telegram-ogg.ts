import { MAX_RECORD_SECONDS } from '../../shared/voice.ts'
import { TelegramVoiceFailure, type OggCode } from './telegram-voice-diagnostics.ts'

export const telegramVoiceLimit = 384 * 1024
export const opusRate = 48_000
const maximumSamples = opusRate * MAX_RECORD_SECONDS
const maximumPacketSamples = 5_760
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 24
  for (let bit = 0; bit < 8; bit++) crc = crc << 1 ^ (crc < 0 ? 0x04c11db7 : 0)
  return crc
})

function pageChecksum(bytes: Buffer, offset: number, end: number) {
  let crc = 0
  for (let i = offset; i < end; i++) {
    const byte = i >= offset + 22 && i < offset + 26 ? 0 : bytes[i]
    crc = crc << 8 ^ crcTable[(crc >>> 24) ^ byte]
  }
  return crc >>> 0
}

function validComments(packet: Buffer) {
  if (packet.length < 16) return false
  let offset = 12 + packet.readUInt32LE(8)
  if (offset + 4 > packet.length) return false
  const count = packet.readUInt32LE(offset)
  offset += 4
  if (count > (packet.length - offset) / 4) return false
  for (let i = 0; i < count; i++) {
    if (offset + 4 > packet.length) return false
    offset += 4 + packet.readUInt32LE(offset)
  }
  return offset <= packet.length
}

// Read only the Opus TOC and frame count to bound work. libopus validates frame contents and sizes.
function packetSamples(packet: Buffer) {
  const config = packet[0] >> 3
  const packing = packet[0] & 3
  const frames = packing === 0 ? 1 : packing < 3 ? 2 : (packet[1] ?? 0) & 63
  const samples = config >= 16 ? 120 << (config & 3) : config >= 12 ? 480 << (config & 1) :
    [480, 960, 1920, 2880][config & 3]
  return frames * samples
}

export function unpackTelegramOpus(bytes: Buffer) {
  if (bytes.length > telegramVoiceLimit) throw new TelegramVoiceFailure('ogg', 'ogg_size_limit')
  if (bytes.length < 27) throw new TelegramVoiceFailure('ogg', 'ogg_page_header', { page: 0, packet: 0 })
  const packets: Buffer[] = []
  const copies: Buffer[] = []
  let serial: number | undefined
  let channels = 0
  let preSkip = 0
  let gain = 0
  let total = 0
  let packetNumber = 0
  let page = 0
  let offset = 0
  let ended = false
  let chunks: Buffer[] = []
  let baseGranule = 0n
  let previousGranule: bigint | undefined
  let endGranule: bigint | undefined
  function fail(code: OggCode): never {
    throw new TelegramVoiceFailure('ogg', code, { page, packet: packetNumber })
  }

  function readPacket(packet: Buffer) {
    if (packetNumber === 0) {
      if (packet.toString('latin1', 0, 8) !== 'OpusHead') fail('opus_head_magic')
      if (packet.length < 19 || (packet[8] <= 1 && packet.length !== 19)) fail('opus_head_size')
      if (packet[8] >= 16) fail('opus_head_version')
      channels = packet[9]
      if (channels !== 1 && channels !== 2) fail('opus_channels')
      if (packet[18] !== 0) fail('opus_mapping')
      preSkip = packet.readUInt16LE(10)
      gain = packet.readInt16LE(16)
    } else if (packetNumber === 1) {
      if (packet.toString('latin1', 0, 8) !== 'OpusTags') fail('opus_tags_magic')
      if (!validComments(packet)) fail('opus_tags_length')
    } else {
      // The pinned WASM wrapper has a fixed input buffer of 3840 bytes per output channel.
      if (packet.length > 3_840 * channels) fail('opus_packet_size')
      const samples = packetSamples(packet)
      if (!samples || samples > maximumPacketSamples) fail('opus_packet_duration')
      total += samples
      if (total > maximumSamples + maximumPacketSamples) fail('opus_decode_limit')
      packets.push(packet)
    }
    packetNumber++
  }

  function readAudioGranule(granule: bigint, pageSamples: number, eos: boolean, legacyMarker: boolean) {
    if (granule === -1n && eos && !pageSamples && previousGranule !== undefined) granule = previousGranule
    if (granule === -1n) fail('ogg_granule_missing')
    if (granule < 0n) fail('ogg_granule_negative')
    const decoded = BigInt(pageSamples)
    if (previousGranule === undefined) {
      if (granule < decoded && !eos) fail('ogg_granule_start')
      baseGranule = granule > decoded ? granule - decoded : 0n
    } else {
      const expected = previousGranule + decoded
      if (!eos && granule !== expected) fail('ogg_granule_delta')
      // Legacy Android may count lookahead that its last partial or empty packet did not encode.
      const legacyOverhang = baseGranule === 0n && (pageSamples || legacyMarker) ? Math.min(preSkip, maximumPacketSamples) : 0
      if (eos && (granule < previousGranule || granule > expected + BigInt(legacyOverhang))) fail('ogg_granule_end')
    }
    previousGranule = granule
    const decodedEnd = baseGranule + BigInt(total)
    return granule > decodedEnd ? decodedEnd : granule
  }

  try {
    while (offset < bytes.length) {
      if (ended) fail('ogg_after_eos')
      if (offset + 27 > bytes.length) fail('ogg_page_header')
      if (bytes.toString('latin1', offset, offset + 4) !== 'OggS') fail('ogg_capture')
      if (bytes[offset + 4] !== 0) fail('ogg_version')
      const flags = bytes[offset + 5]
      if (flags & ~7) fail('ogg_flags')
      if (Boolean(flags & 2) !== (page === 0)) fail('ogg_bos')
      const eos = Boolean(flags & 4)
      const count = bytes[offset + 26]
      if (Boolean(flags & 1) !== Boolean(count && chunks.length)) fail('ogg_continuation')
      serial ??= bytes.readUInt32LE(offset + 14)
      if (serial !== bytes.readUInt32LE(offset + 14)) fail('ogg_serial')
      if (page !== bytes.readUInt32LE(offset + 18)) fail('ogg_sequence')
      const granule = bytes.readBigInt64LE(offset + 6)
      const lace = offset + 27
      const body = lace + count
      if (body > bytes.length) fail('ogg_lacing')
      let end = body
      for (let i = lace; i < body; i++) end += bytes[i]
      if (end > bytes.length) fail('ogg_body')
      if (bytes.readUInt32LE(offset + 22) !== pageChecksum(bytes, offset, end)) fail('ogg_crc')

      const before = packetNumber
      const beforeSamples = total
      let data = body
      let legacyMarker = false
      for (let i = lace; i < body; i++) {
        const length = bytes[i]
        if (!length && !chunks.length && packetNumber >= 2) {
          if (!eos || i !== body - 1 || !packets.length) fail('opus_empty_packet')
          legacyMarker = true
          continue
        }
        chunks.push(bytes.subarray(data, data + length))
        data += length
        if (length === 255) continue
        const packet = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
        if (chunks.length > 1) copies.push(packet)
        chunks = []
        readPacket(packet)
        if (packetNumber <= 2 && i !== body - 1) fail('opus_header_layout')
      }
      if (page === 0 && (packetNumber !== 1 || chunks.length)) fail('opus_header_layout')
      if (eos && chunks.length) fail('ogg_eos_continuation')
      if (eos && !packets.length) fail('opus_no_audio')
      if ((page === 0 || (before < 2 && packetNumber === 2)) && granule !== 0n) fail('ogg_granule_header')
      if (total > beforeSamples || eos) {
        const position = readAudioGranule(granule, total - beforeSamples, eos, legacyMarker)
        if (eos) endGranule = position
      } else if (before === packetNumber && granule !== -1n) {
        fail('ogg_granule_undefined')
      }
      offset = end
      ended = eos
      page++
    }
    if (chunks.length) fail('ogg_eos_continuation')
    // At a clean EOF without EOS, retain only samples up to the last completed audio page.
    const finalGranule = endGranule ?? previousGranule
    if (finalGranule === undefined) fail('opus_no_audio')
    const playable = finalGranule - baseGranule - BigInt(preSkip)
    if (playable < 0n) fail('opus_pre_skip')
    if (playable < 3n || playable > BigInt(maximumSamples)) fail('opus_duration_limit')
    return { packets, channels, preSkip, gain, total, hasEos: ended, playable: Number(playable),
      release: () => copies.forEach((packet) => packet.fill(0)) }
  } catch (error) {
    copies.forEach((packet) => packet.fill(0))
    throw error
  }
}
