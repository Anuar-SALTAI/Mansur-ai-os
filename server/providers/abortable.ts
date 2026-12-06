export async function abortable<T>(start: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  const { promise, reject } = Promise.withResolvers<never>()
  const cancel = () => reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([start(), promise]) }
  finally { signal.removeEventListener('abort', cancel) }
}
