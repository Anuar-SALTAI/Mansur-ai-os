// A trusted host supplies this one-shot pipe from its OS secret store.
export async function readServiceKeys(stream: NodeJS.ReadableStream & { isTTY?: boolean }, count: number, telegramLast = false) {
  if (stream.isTTY) throw new Error('missing_credential_pipe')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > 1024) throw new Error('invalid_credential')
    chunks.push(bytes)
  }
  const bytes = Buffer.concat(chunks)
  chunks.forEach((chunk) => chunk.fill(0))
  const keys = bytes.toString('utf8').trim().split(/\r?\n/)
  bytes.fill(0)
  if (keys.length !== count || keys.some((key, index) => telegramLast && index === count - 1 ?
    !/^\d{4,20}:[A-Za-z0-9_-]{30,80}$/u.test(key) : key.length < 16 || !/^[A-Za-z0-9_-]+$/u.test(key))) {
    throw new Error('invalid_credential')
  }
  return keys
}

export async function readOpenAIKey(stream: NodeJS.ReadableStream & { isTTY?: boolean }) {
  return (await readServiceKeys(stream, 1))[0]
}
