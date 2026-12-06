import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { telegramVoiceLimit, telegramWav } from '../server/remote/telegram-audio.ts'
import { TelegramVoiceFailure, telegramVoiceMessage } from '../server/remote/telegram-voice-diagnostics.ts'
import { duration } from '../server/voice/audio.ts'
import { tempDirectory } from './fixtures/resources.ts'

const fixture = Buffer.from(readFileSync(join(import.meta.dirname, 'fixtures', 'telegram', 'android-eos.ogg.b64'), 'utf8'), 'base64')
const commentPage = 27 + 1 + 19
const count = fixture[commentPage + 26]
const framePage = commentPage + 27 + count + fixture.subarray(commentPage + 27, commentPage + 27 + count).reduce((sum, size) => sum + size, 0)
const firstFrameStart = framePage + 28
const frame = fixture.subarray(firstFrameStart, firstFrameStart + fixture[framePage + 27])
assert.equal(frame.length, 55)
assert.equal(frame[0] & 3, 0)
const payload = frame.subarray(1)
const head = (preSkip = 312, channels = 1, version = 1, mapping = 0) => {
  const packet = Buffer.alloc(version > 1 && version < 16 ? 23 : 19)
  packet.write('OpusHead')
  packet[8] = version
  packet[9] = channels
  packet.writeUInt16LE(preSkip, 10)
  packet.writeUInt32LE(16_000, 12)
  packet[18] = mapping
  return packet
}
const tags = Buffer.concat([Buffer.from('OpusTags'), Buffer.alloc(8)])
function lacing(packet: Buffer) {
  return [...Array<number>(Math.floor(packet.length / 255)).fill(255), packet.length % 255]
}

type Page = { flags: number; granule: bigint; laces: number[]; body: Buffer; serial?: number; sequence?: number }
const contained = (flags: number, granule: number | bigint, ...packets: Buffer[]): Page => ({
  flags, granule: BigInt(granule), laces: packets.flatMap(lacing), body: Buffer.concat(packets),
})
function blob(...pages: Page[]) {
  return Buffer.concat(pages.map(({ flags, granule, laces, body, serial = 17, sequence }, index) => {
    const bytes = Buffer.alloc(27 + laces.length + body.length)
    bytes.write('OggS')
    bytes[5] = flags
    bytes.writeBigInt64LE(granule, 6)
    bytes.writeUInt32LE(serial, 14)
    bytes.writeUInt32LE(sequence ?? index, 18)
    bytes[26] = laces.length
    bytes.set(laces, 27)
    body.copy(bytes, 27 + laces.length)
    let crc = 0
    for (const byte of bytes) {
      crc ^= byte << 24
      for (let bit = 0; bit < 8; bit++) crc = crc << 1 ^ (crc < 0 ? 0x04c11db7 : 0)
    }
    bytes.writeUInt32LE(crc >>> 0, 22)
    return bytes
  }))
}
const headers = () => [contained(2, 0, head()), contained(0, 0, tags)]
const single = (granule = 960, preSkip = 312) => blob(contained(2, 0, head(preSkip)), contained(0, 0, tags), contained(4, granule, frame))
const signal = () => AbortSignal.timeout(5_000)

function voicePages(packetCount: number, eos: boolean, preSkip = 312) {
  const pages = [contained(2, 0, head(preSkip)), contained(0, 0, tags)]
  for (let i = 0; i < packetCount; i += 50) {
    const end = Math.min(packetCount, i + 50)
    pages.push(contained(eos && end === packetCount ? 4 : 0, end * 960, ...Array<Buffer>(end - i).fill(frame)))
  }
  return pages
}

test('complete recordings without EOS decode for 2, 4, 10 and 25 seconds, with no synthesized tail', async () => {
  for (const seconds of [2, 4, 10, 25]) {
    const pages = voicePages(seconds * 50, false, 0)
    const bytes = blob(...pages, contained(0, -1))
    const warnings: string[] = []
    const wav = await telegramWav(bytes, signal(), (_stage, code) => warnings.push(code),
      { verifiedSize: bytes.length, durationSeconds: seconds })
    assert.equal(duration(wav), seconds)
    assert.equal(warnings.filter((code) => code === 'ogg_no_eos').length, 1)
    pages[pages.length - 1].flags = 4
    assert.deepEqual(wav, await telegramWav(blob(...pages), signal()))
  }
})

test('EOF compatibility rejects damaged or incomplete audio, including complete pages with incomplete packets', async () => {
  const pages = voicePages(100, false)
  const bytes = blob(...pages)
  const damaged = Buffer.from(bytes)
  damaged[damaged.length - 1] ^= 1
  await assert.rejects(telegramWav(damaged, signal()), { code: 'ogg_crc' })
  await assert.rejects(telegramWav(bytes.subarray(0, -1), signal()), { code: 'ogg_body' })
  await assert.rejects(telegramWav(blob(...pages, { flags: 0, granule: -1n, laces: [255], body: Buffer.alloc(255) }), signal()),
    { code: 'ogg_eos_continuation' })
  await assert.rejects(telegramWav(blob(...pages.slice(0, -1), { ...pages.at(-1)!, sequence: pages.length }), signal()),
    { code: 'ogg_sequence' })
  await assert.rejects(telegramWav(blob(...voicePages(1251, false, 0)), signal()), { code: 'opus_duration_limit' })
  await assert.rejects(telegramWav(blob(...voicePages(1, false, 961)), signal()), { code: 'opus_pre_skip' })
})

test('compatible Ogg Opus versions, mono and stereo, nonzero timeline offsets, pre-skip and EOS trims', async () => {
  const start = 9_007_199_254_740_992n
  const samples = [
    [single(800), 488],
    [blob(contained(2, 0, head(312, 1, 2)), contained(0, 0, tags), contained(4, 960, frame)), 648],
    [blob(...headers(), contained(0, start + 960n, frame), contained(4, start + 1920n, frame)), 1608],
    [blob(contained(2, 0, head(1300, 2, 2)), contained(0, 0, tags),
      contained(0, start + 960n, frame), contained(0, start + 1920n, frame), contained(4, start + 2500n, frame)), 1200],
    [blob(...headers(), contained(0, 960, frame), contained(4, -1)), 648],
    [blob(...headers(), contained(0, 960, frame), contained(4, 2120, frame)), 1608],
    [blob(...headers(), contained(0, 960, frame), contained(4, 960, Buffer.alloc(0))), 648],
  ] as const
  for (const [input, playable] of samples) {
    const wav = await telegramWav(input, signal())
    assert.equal(wav.readUInt16LE(22), 1)
    assert.equal(wav.readUInt32LE(24), 16_000)
    assert.equal(duration(wav), Math.floor(playable / 3) / 16_000)
    assert.ok(wav.subarray(44).some((byte) => byte !== 0))
  }
})

test('Opus packings 0 through 3, padded VBR, split OpusTags and exact-255 packet continuation decode', async () => {
  const p1 = Buffer.concat([Buffer.from([frame[0] | 1]), payload, payload])
  const p2 = Buffer.concat([Buffer.from([frame[0] | 2, payload.length]), payload, payload])
  const p3 = Buffer.concat([Buffer.from([frame[0] | 3, 3]), payload, payload, payload])
  const pad = 255 - 3 - payload.length
  const exact = Buffer.concat([Buffer.from([frame[0] | 3, 0x41, pad]), payload, Buffer.alloc(pad)])
  const large = Buffer.concat([Buffer.from([frame[0] | 3, 0xc3, 250, payload.length, payload.length]),
    payload, payload, payload, Buffer.alloc(250)])
  const comments = Buffer.concat([tags, Buffer.alloc(320)])
  const input = blob(contained(2, 0, head()),
    { flags: 0, granule: -1n, laces: [255], body: comments.subarray(0, 255) },
    { flags: 1, granule: 0n, laces: [comments.length - 255], body: comments.subarray(255) },
    contained(0, 7680, frame, p1, p2, p3),
    { flags: 0, granule: -1n, laces: [255], body: exact },
    { flags: 1, granule: 8640n, laces: [0, 255], body: large.subarray(0, 255) },
    { flags: 5, granule: 11_520n, laces: [large.length - 255], body: large.subarray(255) })
  // The page that completes the exact-255 packet must carry its ending position even if the next packet starts there.
  const wav = await telegramWav(input, signal())
  assert.equal(duration(wav), (11_520 - 312) / 48_000)
})

test('invalid Ogg and Opus container invariants report their own diagnostic code and stage', async () => {
  const corrupt = (byte: number, value: number) => { const data = single(); data[byte] = value; return data }
  const withHeader = (id: Buffer, comment = tags) => blob(contained(2, 0, id), contained(0, 0, comment), contained(4, 960, frame))
  const cases = {
    ogg_size_limit: Buffer.alloc(telegramVoiceLimit + 1),
    ogg_page_header: single().subarray(0, 25),
    ogg_capture: corrupt(0, 0xce),
    ogg_version: corrupt(4, 1),
    ogg_flags: corrupt(5, 0x82),
    ogg_bos: corrupt(5, 0),
    ogg_serial: blob(...headers(), { ...contained(4, 960, frame), serial: 25 }),
    ogg_sequence: blob(...headers(), { ...contained(4, 960, frame), sequence: 3 }),
    ogg_continuation: blob(...headers(), contained(5, 960, frame)),
    ogg_lacing: single().subarray(0, -frame.length - 1),
    ogg_body: single().subarray(0, -1),
    ogg_crc: corrupt(single().length - 1, (single().at(-1) ?? 0) ^ 1),
    ogg_granule_header: blob(contained(2, 1, head()), contained(0, 0, tags), contained(4, 960, frame)),
    ogg_granule_undefined: blob(...headers(), { flags: 0, granule: 0n, laces: [255], body: Buffer.alloc(255) }),
    ogg_granule_missing: single(-1),
    ogg_granule_negative: single(-2),
    ogg_granule_start: blob(...headers(), contained(0, 959, frame), contained(4, 1920, frame)),
    ogg_granule_delta: blob(...headers(), contained(0, 960, frame), contained(0, 1921, frame), contained(4, 2880, frame)),
    ogg_granule_end: blob(...headers(), contained(0, 960, frame), contained(4, 959, frame)),
    ogg_eos_continuation: blob(...headers(), { flags: 4, granule: 960n, laces: [255], body: Buffer.alloc(255) }),
    ogg_after_eos: Buffer.concat([single(), Buffer.alloc(1)]),
    opus_head_magic: withHeader(Buffer.alloc(19)),
    opus_head_size: withHeader(head().subarray(0, -1)),
    opus_head_version: withHeader(head(312, 1, 16)),
    opus_channels: withHeader(head(312, 3)),
    opus_mapping: withHeader(head(312, 2, 1, 1)),
    opus_tags_magic: withHeader(head(), Buffer.alloc(16)),
    opus_tags_length: withHeader(head(), tags.subarray(0, -1)),
    opus_header_layout: blob(contained(2, 0, head(), tags), contained(4, 960, frame)),
    opus_empty_packet: blob(...headers(), contained(4, 960, Buffer.alloc(0), frame)),
    opus_packet_size: blob(...headers(), contained(4, 960, Buffer.alloc(3841))),
    opus_packet_duration: blob(...headers(), contained(4, 960, Buffer.from([0xff, 0]))),
    opus_decode_limit: blob(...voicePages(1257, true)),
    opus_no_audio: blob(contained(2, 0, head()), contained(4, 0, tags)),
    opus_pre_skip: single(800, 801),
    opus_duration_limit: blob(...voicePages(1251, true)),
  }
  for (const [expected, input] of Object.entries(cases)) {
    const audit: string[] = []
    await assert.rejects(telegramWav(input, signal(), (stage, code) => audit.push(stage + '/' + code)), (error: unknown) => {
      assert.ok(error instanceof TelegramVoiceFailure)
      assert.equal(error.stage, 'ogg', expected)
      assert.equal(error.code, expected)
      return true
    })
    assert.deepEqual(audit, ['ogg/' + expected])
  }
  const error = new TelegramVoiceFailure('ogg', 'ogg_crc')
  assert.match(telegramVoiceMessage(error, 'ru'), /Контрольная сумма.+ogg\/ogg_crc/su)
  assert.match(telegramVoiceMessage(error, 'kk'), /бақылау сомасы.+ogg\/ogg_crc/su)
})

test('libopus rejects invalid packet contents after passing the container checks', async () => {
  const input = blob(...headers(), contained(4, 1920, Buffer.from([frame[0] | 1, 1])))
  await assert.rejects(telegramWav(input, signal()), { stage: 'decode', code: 'opus_frame_invalid' })
})

test('offline diagnostics accept the exact input file and expose only bounded JSON on failure', async () => {
  using dir = tempDirectory('mansur-ogg-cli-')
  const root = join(import.meta.dirname, '..')
  const file = join(dir.path, 'private file name.oga')
  const tool = join(root, 'scripts', 'diagnose-telegram-audio.mjs')
  const run = () => promisify(execFile)(process.execPath, [tool, file], { cwd: dir.path, timeout: 8_000, windowsHide: true })
  writeFileSync(file, single())
  assert.deepEqual(JSON.parse((await run()).stdout), { ok: true, durationMs: 14 })
  writeFileSync(file, blob(...voicePages(100, false)))
  assert.deepEqual(JSON.parse((await run()).stdout), { ok: true, durationMs: 1994, warning: 'ogg_no_eos' })
  writeFileSync(file, Buffer.concat([Buffer.from('synthetic private text'), Buffer.alloc(20)]))
  await assert.rejects(run(), (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
    assert.equal(error.code, 1)
    assert.deepEqual(JSON.parse(error.stdout ?? ''), { ok: false, stage: 'ogg', code: 'ogg_capture', page: 0, packet: 0 })
    assert.equal(error.stderr, '')
    return true
  })
})
