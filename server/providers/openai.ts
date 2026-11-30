import OpenAI from 'openai'
import type { Response, ResponseUsage } from 'openai/resources/responses/responses'
import type { Usage } from '../../shared/protocol.ts'
import { MAX_CLOUD_OUTPUT_TOKENS } from '../tariffs.ts'
import { ProviderError, type MeteredProvider, type ModelRequest, type RequestAccounting } from './model.ts'

function upstreamError(error: unknown): never {
  if (error instanceof ProviderError) throw error
  if (error instanceof OpenAI.APIError) {
    if (error.status === 404 || (error.status === 400 && error.code === 'model_not_found')) throw new ProviderError('provider_model', true)
    if (error.status === 401 || error.status === 403) throw new ProviderError('provider_auth', true)
    if (error.status === 429) {
      throw new ProviderError(error.code === 'insufficient_quota' ? 'provider_quota' : 'provider_rate_limit', true)
    }
    if (error.status === 400 || error.status === 422) throw new ProviderError('provider_unavailable', true)
  }
  throw new ProviderError('provider_unavailable')
}

function unpackUsage(usage: ResponseUsage): Usage | undefined {
  const input = usage.input_tokens_details
  const output = usage.output_tokens_details
  if (!input || !output) return undefined
  const writes = input.cache_write_tokens_details
  const cacheWrite30m = writes?.ttl_30m_tokens ?? 0
  const cacheWrite12h = writes?.ttl_12h_tokens ?? 0
  if ((input.cache_write_tokens ?? 0) !== cacheWrite30m + cacheWrite12h ||
      usage.total_tokens !== usage.input_tokens + usage.output_tokens) return undefined
  return {
    input: usage.input_tokens, cached: input.cached_tokens, cacheWrite30m, cacheWrite12h,
    output: usage.output_tokens, reasoning: output.reasoning_tokens,
  }
}

export class OpenAIProvider implements MeteredProvider {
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

  #input({ messages, instructions }: ModelRequest) {
    return { model: this.#model, instructions, input: messages.map(({ role, content }) => ({ role, content })),
      reasoning: { effort: 'none' as const } }
  }

  async countInput(request: ModelRequest) {
    try {
      const count = await this.#client.responses.inputTokens.count(this.#input(request), { signal: request.signal })
      return count.input_tokens
    } catch (error) {
      return upstreamError(error)
    }
  }

  #usage(response: Response, onUsage?: (usage: Usage) => void) {
    if (!response || response.model !== this.#model || response.service_tier !== 'default' || !response.usage) return
    const usage = unpackUsage(response.usage)
    if (usage) onUsage?.(usage)
  }

  async *stream(request: ModelRequest, accounting?: RequestAccounting) {
    try {
      const { data: events, request_id: requestId } = await this.#client.responses.create({
        ...this.#input(request),
        stream: true,
        store: false,
        background: false,
        service_tier: 'default',
        prompt_cache_options: { ttl: '30m' },
        max_output_tokens: MAX_CLOUD_OUTPUT_TOKENS,
      }, { signal: request.signal, headers: accounting ? { 'X-Client-Request-Id': accounting.clientRequestId } : undefined })
        .withResponse()
      if (requestId) accounting?.onRequestId(requestId)
      for await (const event of events) {
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') yield event.delta
        if (event.type === 'response.completed') {
          this.#usage(event.response, accounting?.onUsage)
          return
        }
        if (event.type === 'response.incomplete' || event.type === 'response.failed') {
          this.#usage(event.response, accounting?.onUsage)
          throw new ProviderError(event.type === 'response.incomplete' ? 'provider_incomplete' : 'provider_unavailable')
        }
        if (event.type === 'error') throw new ProviderError('provider_unavailable')
      }
      throw new ProviderError('provider_incomplete')
    } catch (error) {
      if (request.signal.aborted) throw error
      upstreamError(error)
    }
  }
}
