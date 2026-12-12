import type { ProviderCompletion } from '../../shared/agents.ts'
import { CoreError } from '../errors.ts'
import { abortable } from './abortable.ts'

export async function collectModelText(stream: AsyncIterable<string>, signal: AbortSignal, maxChars: number) {
  const iterator = stream[Symbol.asyncIterator]()
  let complete = false
  let output = ''
  try {
    for (;;) {
      const chunk = await abortable(() => iterator.next(), signal)
      if (chunk.done) {
        complete = true
        return output
      }
      output += chunk.value
      if (output.length > maxChars) throw new CoreError('response_limit')
    }
  } finally {
    if (!complete && iterator.return) void Promise.resolve().then(() => iterator.return!()).catch(() => {})
  }
}

export function rejectIncomplete(completion?: ProviderCompletion) {
  if (!completion || completion.state === 'completed') return
  if (completion.state === 'refused') throw new CoreError('provider_refused')
  if (completion.reason === 'max_output_tokens') throw new CoreError('output_token_limit')
  if (completion.reason === 'max_messages') throw new CoreError('provider_message_limit')
  if (completion.reason === 'content_filter') throw new CoreError('provider_filtered')
  throw new CoreError('provider_incomplete')
}
