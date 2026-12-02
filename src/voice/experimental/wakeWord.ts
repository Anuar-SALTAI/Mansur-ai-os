type SpeechResult = Event & {
  resultIndex: number
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>
}
type LocalRecognizer = EventTarget & {
  processLocally: boolean
  lang: string
  continuous: boolean
  interimResults: boolean
  start(): void
  abort(): void
}
export type LocalRecognition = {
  new(): LocalRecognizer
  available?(options: { langs: string[]; processLocally: true }): Promise<string>
}

// Unmounted in the release. Never downloads language packs or uses browser cloud STT.
export async function listenForWakeWord(
  recognition: LocalRecognition | undefined, locale: 'kk-KZ' | 'ru-RU', signal: AbortSignal, optedIn: boolean,
) {
  if (!optedIn || signal.aborted || !recognition?.available) return false
  const availability = await recognition.available({ langs: [locale], processLocally: true }).catch(() => 'unavailable')
  if (availability !== 'available' || signal.aborted) return false
  const local = new recognition()
  if (typeof local.processLocally !== 'boolean') return false
  local.processLocally = true
  if (local.processLocally !== true) return false
  local.lang = locale
  local.continuous = true
  local.interimResults = false
  return new Promise<boolean>((resolve) => {
    let finished = false
    const done = (heard: boolean) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      local.removeEventListener('result', result)
      local.removeEventListener('error', cancel)
      local.removeEventListener('end', cancel)
      try { local.abort() } catch { /* The recognizer may already have ended. */ }
      resolve(heard)
    }
    const cancel = () => done(false)
    const result = (event: Event) => {
      const { resultIndex, results } = event as SpeechResult
      for (let index = resultIndex; index < results.length; index++) {
        const phrase = results[index]
        if (phrase.isFinal && /^(?:мансұр|мансур)[.!]*$/iu.test(phrase[0].transcript.trim())) {
          done(true)
          return
        }
      }
    }
    const timer = setTimeout(cancel, 30_000)
    signal.addEventListener('abort', cancel, { once: true })
    local.addEventListener('result', result)
    local.addEventListener('error', cancel)
    local.addEventListener('end', cancel)
    try { local.start() } catch { cancel() }
  })
}
