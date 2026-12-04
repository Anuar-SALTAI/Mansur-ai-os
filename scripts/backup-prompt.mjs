import { validPassphrase } from '../shared/backup.ts'

export function backupFolders(env = process.env) {
  return { secondary: env.MANSUR_BACKUP_SECONDARY_DIR, offsite: env.MANSUR_BACKUP_OFFSITE_DIR }
}

export function promptRecoveryPhrase() {
  if (!process.stdin.isTTY) throw new Error('interactive_console_required')
  return new Promise((resolve, reject) => {
    let value = ''
    const stdin = process.stdin
    const previous = stdin.isRaw
    process.stderr.write('Recovery passphrase (hidden): ')
    stdin.setEncoding('utf8')
    stdin.setRawMode(true)
    const finish = (cancelled) => {
      stdin.off('data', accept)
      stdin.setRawMode(Boolean(previous))
      stdin.pause()
      process.stderr.write('\n')
      if (cancelled || !validPassphrase(value) || value === process.env.MANSUR_LOCAL_PASSWORD) reject(new Error('invalid_recovery_passphrase'))
      else resolve(value)
      value = ''
    }
    const accept = (chunk) => {
      for (const char of chunk) {
        if (char === '\u0003' || char === '\u0004') return finish(true)
        if (char === '\r' || char === '\n') return finish(false)
        if (char === '\b' || char === '\u007f') value = Array.from(value).slice(0, -1).join('')
        else if (char >= ' ' && value.length < 257) value += char
      }
    }
    stdin.on('data', accept)
    stdin.resume()
  })
}

export async function readRecoveryPhrase() {
  if (process.stdin.isTTY) return promptRecoveryPhrase()
  const chunks = []
  try {
    let bytes = 0
    for await (const chunk of process.stdin) {
      const data = Buffer.from(chunk)
      chunks.push(data)
      bytes += data.byteLength
      if (bytes > 1024) throw new Error('invalid_recovery_passphrase')
    }
    const value = Buffer.concat(chunks)
    try {
      const line = value.toString('utf8').replace(/\r?\n$/u, '')
      if (!validPassphrase(line) || /[\r\n]/u.test(line) || line === process.env.MANSUR_LOCAL_PASSWORD) throw new Error('invalid_recovery_passphrase')
      return line
    } finally { value.fill(0) }
  } finally { chunks.forEach((chunk) => chunk.fill(0)) }
}
