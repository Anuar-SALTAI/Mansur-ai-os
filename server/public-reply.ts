// Streaming filter for explicit private reasoning markup embedded in otherwise public text.
const sections = ['think', 'thinking', 'analysis', 'reasoning', 'scratchpad', 'chain_of_thought']
const markers = new Map(sections.flatMap((name) => [
  [`<${name}>`, name], [`</${name}>`, '/' + name], [`[${name}]`, name], [`[/${name}]`, '/' + name],
]))
markers.set('<|channel|>analysis<|message|>', '@private')
markers.set('<|channel|>commentary<|message|>', '@private')
markers.set('<|channel|>final<|message|>', '@public')
for (const marker of ['<|end|>', '<|start|>', '<|message|>']) markers.set(marker, '@ignore')
const tokens = [...markers.keys()]

export class PublicReply {
  #pending = ''
  readonly #sections: string[] = []
  #privateChannel = false

  push(chunk: string) {
    this.#pending += chunk
    let text = ''
    let offset = 0
    const lower = this.#pending.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    while (offset < lower.length) {
      const next = lower.slice(offset).search(/[<[]/u)
      const markerAt = next < 0 ? lower.length : offset + next
      if (!this.#privateChannel && !this.#sections.length) text += this.#pending.slice(offset, markerAt)
      offset = markerAt
      if (offset === lower.length) break
      const token = tokens.find((candidate) => lower.startsWith(candidate, offset))
      if (!token) {
        const suffix = lower.slice(offset)
        if (tokens.some((candidate) => candidate.startsWith(suffix))) break
        if (!this.#privateChannel && !this.#sections.length) text += this.#pending[offset]
        offset++
        continue
      }
      const action = markers.get(token)!
      if (action === '@private' || action === '@public') this.#privateChannel = action === '@private'
      else if (action.startsWith('/')) {
        if (this.#sections.at(-1) === action.slice(1)) this.#sections.pop()
      } else if (action !== '@ignore') this.#sections.push(action)
      offset += token.length
    }
    this.#pending = this.#pending.slice(offset)
    return text
  }

  finish() {
    // Keep an ordinary lone delimiter. Longer partial control markers remain hidden.
    const tail = !this.#privateChannel && !this.#sections.length && this.#pending.length === 1 ? this.#pending : ''
    this.#pending = ''
    return tail
  }
}

export function publicReply(text: string) {
  const filter = new PublicReply()
  return filter.push(text) + filter.finish()
}
