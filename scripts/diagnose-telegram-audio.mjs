import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { telegramVoiceLimit, telegramWav } from '../server/remote/telegram-audio.ts'
import { TelegramVoiceFailure, telegramNoEosWarning } from '../server/remote/telegram-voice-diagnostics.ts'
import { duration } from '../server/voice/audio.ts'

async function analyze(path) {
  const input = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  const data = Buffer.alloc(telegramVoiceLimit + 1)
  try {
    const stat = await input.stat()
    if (!stat.isFile()) return { ok: false, stage: 'input', code: 'not_regular_file' }
    if (stat.size > telegramVoiceLimit) throw new TelegramVoiceFailure('ogg', 'ogg_size_limit')
    let total = 0
    while (total < data.length) {
      const { bytesRead } = await input.read(data, total, data.length - total, total)
      if (!bytesRead) break
      total += bytesRead
    }
    if (total !== stat.size) return { ok: false, stage: 'input', code: 'size_changed' }
    let warning
    const wav = await telegramWav(data.subarray(0, total), AbortSignal.timeout(10_000), (_stage, code) => {
      if (code === telegramNoEosWarning) warning = code
    })
    try {
      return { ok: true, durationMs: Math.round(duration(wav) * 1_000), warning }
    } finally { wav.fill(0) }
  } finally {
    data.fill(0)
    await input.close()
  }
}

let result
try {
  result = process.argv.length === 3 ? await analyze(process.argv[2]) : { ok: false, stage: 'input', code: 'usage' }
} catch (error) {
  result = error instanceof TelegramVoiceFailure ? { ok: false, stage: error.stage, code: error.code, ...error.location } :
    { ok: false, stage: 'input', code: 'read_failed' }
}
console.log(JSON.stringify(result))
if (!result.ok) process.exitCode = result.stage === 'input' ? 2 : 1
