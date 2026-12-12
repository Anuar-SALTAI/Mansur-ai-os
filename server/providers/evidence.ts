// Return the source spelling and its offsets. Only whitespace can be normalized.
export function exactExcerpt(source: string, fragment: string, minimum = 1) {
  const text = fragment.trim()
  if (Array.from(text).length < minimum) return
  const start = source.indexOf(text)
  if (start >= 0) return { text, start, end: start + text.length }

  let normalized = ''
  const offsets: number[] = []
  for (const match of source.matchAll(/\s+|[^\s]+/gu)) {
    if (/^\s/u.test(match[0])) {
      normalized += ' '
      offsets.push(match.index)
    } else {
      normalized += match[0]
      for (let i = 0; i < match[0].length; i++) offsets.push(match.index + i)
    }
  }
  const needle = text.replace(/\s+/gu, ' ')
  const index = normalized.indexOf(needle)
  if (index < 0) return
  const first = offsets[index]
  const end = offsets[index + needle.length - 1] + 1
  return { text: source.slice(first, end), start: first, end }
}

export function uniqueBy<T,K>(items: readonly T[], key: (item: T) => K): T[] {
  const seen = new Set<K>()
  return items.filter((item) => {
    const identity = key(item)
    if (seen.has(identity)) return false
    seen.add(identity)
    return true
  })
}
