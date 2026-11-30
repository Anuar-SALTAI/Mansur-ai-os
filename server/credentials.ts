// A trusted host supplies this one-shot pipe from its OS secret store.
export async function readOpenAIKey(stream: NodeJS.ReadableStream & { isTTY?: boolean }) {
  if (stream.isTTY) throw new Error('missing_credential_pipe')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk as Uint8Array)
    size += bytes.length
    if (size > 1024) throw new Error('invalid_credential')
    chunks.push(bytes)
  }
  const key = Buffer.concat(chunks).toString('utf8').trim()
  if (key.length < 16 || !/^[A-Za-z0-9_-]+$/.test(key)) throw new Error('invalid_credential')
  return key
}
