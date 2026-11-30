import type { Turn } from '../shared/protocol.ts'
import type { ModelMessage } from './providers/model.ts'

const CONTEXT_LIMIT = 24_000
type HistoryTurn = Pick<Turn, 'input' | 'output' | 'status' | 'error'>

export function buildContext(history: readonly HistoryTurn[], text: string, continuation: boolean) {
  const selected: { turn: HistoryTurn; output: string }[] = []
  let remaining = CONTEXT_LIMIT - text.length
  for (const turn of history) {
    const available = remaining - turn.input.length
    if (available < 0 || (selected.length && turn.output.length > available)) break
    const output = turn.output.length > available
      ? turn.output.slice(turn.output.length - available).replace(/^[\uDC00-\uDFFF]/, '') : turn.output
    selected.push({ turn, output })
    remaining = available - output.length
  }

  const messages: ModelMessage[] = []
  const notes: string[] = []
  for (const [index, { turn, output }] of selected.reverse().entries()) {
    messages.push({ role: 'user', content: turn.input })
    if (output) messages.push({ role: 'assistant', content: output })
    if (turn.status !== 'completed') {
      const reason = turn.error ?? (turn.status === 'cancelled' ? 'cancelled_by_user'
        : turn.status === 'interrupted' ? 'server_restart' : 'unknown')
      notes.push(`After prior user message #${index + 1}, the reply did not complete (status: ${turn.status}, reason: ${reason}).`
        + (output ? ' Its visible text is a partial reply.' : ' No visible reply was received.'))
    }
    if (output.length < turn.output.length) notes.push(`Only the end of reply #${index + 1} fits in context.`)
  }
  if (notes.length) {
    notes.unshift('Application record of earlier replies. A partial reply is not a completed answer. Use this record if asked why a reply stopped. If the cause is unknown, say so.')
  }
  if (continuation) {
    notes.push('Continue the most recent partial reply from its last visible text. Do not repeat or summarize the previous text. Start with the next needed words, continuing an unfinished sentence when appropriate. Preserve the language and structure. Do not add a preamble.')
  }
  messages.push({ role: 'user', content: text })
  return { messages, instructions: notes.join('\n') }
}
