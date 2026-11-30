import OpenAI from 'openai'
import { ProviderError, type ModelProvider, type ModelRequest } from './model.ts'

export class OpenAIProvider implements ModelProvider {
  readonly #client: OpenAI
  readonly #model: string

  constructor(apiKey: string, model: string, transport?: typeof fetch) {
    this.#model = model
    this.#client = new OpenAI({
      apiKey,
      baseURL: 'https://api.openai.com/v1',
      organization: null,
      project: null,
      maxRetries: 0,
      logLevel: 'off',
      fetch: (input, init) => (transport ?? globalThis.fetch)(input, { ...init, redirect: 'error' }),
    })
  }

  async *stream({ messages, instructions, signal }: ModelRequest) {
    try {
      const events = await this.#client.responses.create({
        model: this.#model,
        instructions,
        input: messages.map(({ role, content }) => ({ role, content })),
        stream: true,
        store: false,
        max_output_tokens: 1_400,
      }, { signal })
      for await (const event of events) {
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') yield event.delta
        if (event.type === 'response.completed') return
        if (event.type === 'response.incomplete') throw new ProviderError('provider_incomplete')
        if (event.type === 'response.failed' || event.type === 'error') throw new ProviderError('provider_unavailable')
      }
      throw new ProviderError('provider_incomplete')
    } catch (error) {
      if (signal.aborted || error instanceof ProviderError) throw error
      if (error instanceof OpenAI.APIError) {
        if (error.status === 401 || error.status === 403) throw new ProviderError('provider_auth')
        if (error.status === 429) throw new ProviderError('provider_rate_limit')
      }
      throw new ProviderError('provider_unavailable')
    }
  }
}
