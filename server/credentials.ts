async function readPipe(stream: NodeJS.ReadableStream & { isTTY?: boolean }, limit: number) {
  if (stream.isTTY) throw new Error('missing_credential_pipe')
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk as Uint8Array)
      chunks.push(bytes)
      size += bytes.length
      if (size > limit) throw new Error('invalid_credential')
    }
    const bytes = Buffer.concat(chunks)
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      throw new Error('invalid_credential')
    } finally { bytes.fill(0) }
  } finally { for (const chunk of chunks) chunk.fill(0) }
}

function checkKeys(keys: string[], count: number, telegramLast: boolean) {
  if (keys.length !== count || keys.some((key, index) => telegramLast && index === count - 1 ?
    !/^\d{4,20}:[A-Za-z0-9_-]{30,80}$/u.test(key) : key.length < 16 || !/^[A-Za-z0-9_-]+$/u.test(key))) {
    throw new Error('invalid_credential')
  }
  return keys
}

export function validLocalPassword(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length >= 16 && value.length <= 256 && !value.includes('\0') && !/[\r\n]/u.test(value)
}

// A trusted host supplies this one-shot pipe from its OS secret store.
export async function readServiceKeys(stream: NodeJS.ReadableStream & { isTTY?: boolean }, count: number, telegramLast = false) {
  return checkKeys((await readPipe(stream, 1024)).trim().split(/\r?\n/), count, telegramLast)
}

// Windows launcher packs an exact UTF-8 local password followed by the usual keys.
export async function readLaunchCredentials(stream: NodeJS.ReadableStream & { isTTY?: boolean }, count: number, telegramLast = false) {
  const [password, ...keys] = (await readPipe(stream, 2048)).replace(/\r?\n$/u, '').split(/\r?\n/)
  if (!validLocalPassword(password)) throw new Error('invalid_credential')
  return { password, keys: checkKeys(keys, count, telegramLast) }
}

export async function readOpenAIKey(stream: NodeJS.ReadableStream & { isTTY?: boolean }) {
  return (await readServiceKeys(stream, 1))[0]
}
