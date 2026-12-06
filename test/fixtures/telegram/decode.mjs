import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { telegramWav } from '../../../server/remote/telegram-audio.ts'
import { duration } from '../../../server/voice/audio.ts'

assert.ok(process.permission)
assert.equal(process.permission.has('fs.read'), false)
assert.equal(process.permission.has('fs.write'), false)
assert.equal(process.permission.has('child'), false)
assert.equal(process.permission.has('worker'), false)

const [path, seconds] = process.argv.slice(2)
const signal = AbortSignal.timeout(5_000)
const bytes = Buffer.from(readFileSync(path, 'utf8'), 'base64')
const wav = await telegramWav(bytes, signal)
assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
assert.equal(wav.readUInt16LE(22), 1)
assert.equal(wav.readUInt32LE(24), 16000)
assert.equal(wav.readUInt16LE(34), 16)
assert.ok(Math.abs(duration(wav) - Number(seconds)) < 0.03)
assert.ok(wav.subarray(44).some((byte) => byte !== 0))
const damaged = Buffer.from(bytes)
damaged[damaged.length - 2] ^= 1
await assert.rejects(telegramWav(damaged, signal), { stage: 'ogg', code: 'ogg_crc' })
await assert.rejects(telegramWav(bytes.subarray(0, -1), signal), { stage: 'ogg', code: /ogg_(page_header|lacing|body)/u })
