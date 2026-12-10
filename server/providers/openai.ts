import OpenAI from 'openai'
import type { Response, ResponseFormatTextJSONSchemaConfig, ResponseUsage } from 'openai/resources/responses/responses'
import type { ProviderCompletion } from '../../shared/agents.ts'
import type { TurnError, Usage } from '../../shared/protocol.ts'
import { ProviderError, type MeteredProvider, type ModelRequest, type RequestAccounting } from './model.ts'

function upstreamError(error: unknown): never {
  if (error instanceof ProviderError) throw error
  if (error instanceof OpenAI.APIConnectionTimeoutError) throw new ProviderError('timeout')
  if (error instanceof OpenAI.APIConnectionError || error instanceof TypeError) {
    throw new ProviderError('provider_connection')
  }
  if (error instanceof OpenAI.APIError) {
    const requestId = error.requestID ?? undefined
    if (error.status === 400 && (error.code === 'invalid_json_schema' || error.param?.startsWith('text.format'))) {
      throw new ProviderError('provider_schema_rejected', true, requestId)
    }
    if (error.status === 408 || error.status === 504) throw new ProviderError('timeout', false, requestId)
    if (error.status === 404 || (error.status === 400 && error.code === 'model_not_found')) throw new ProviderError('provider_model', true, requestId)
    if (error.status === 401 || error.status === 403) throw new ProviderError('provider_auth', true, requestId)
    if (error.status === 429) {
      throw new ProviderError(error.code === 'insufficient_quota' ? 'provider_quota' : 'provider_rate_limit', true, requestId)
    }
    if (error.status === 400 || error.status === 422) throw new ProviderError('provider_unavailable', true, requestId)
    throw new ProviderError('provider_unavailable', false, requestId)
  }
  throw new ProviderError('provider_unavailable')
}

function incompleteReason(details: Response['incomplete_details']): NonNullable<ProviderCompletion['reason']> {
  switch (details?.reason) {
    case 'max_output_tokens':
    case 'max_messages':
    case 'content_filter': return details.reason
    default: return 'other'
  }
}

function incompleteError(reason: ProviderCompletion['reason']): TurnError {
  switch (reason) {
    case 'max_output_tokens': return 'output_token_limit'
    case 'max_messages': return 'provider_message_limit'
    case 'content_filter': return 'provider_filtered'
    default: return 'provider_incomplete'
  }
}

function failedError(code?: string | null): TurnError {
  switch (code) {
    case 'rate_limit_exceeded': return 'provider_rate_limit'
    case 'vector_store_timeout': return 'timeout'
    case 'bio_policy':
    case 'misalignment_policy_violation':
    case 'content_filter': return 'provider_filtered'
    default: return 'provider_unavailable'
  }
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

  #input({ messages, instructions, structured }: ModelRequest) {
    const format: ResponseFormatTextJSONSchemaConfig | undefined = structured &&
      { type: 'json_schema', name: structured.name, schema: structured.schema, strict: true }
    return { model: this.#model, instructions, input: messages.map(({ role, content }) => ({ role, content })),
      reasoning: { effort: 'none' as const }, ...(format && { text: { format } }) }
  }

  #generation(request: ModelRequest) {
    return { ...this.#input(request), store: false, background: false, service_tier: 'default' as const,
      prompt_cache_options: { ttl: '30m' as const }, max_output_tokens: request.maxOutputTokens }
  }

  async countInput(request: ModelRequest,onRequestId?: (id: string)=>void) {
    try {
      const {data:count,request_id}=await this.#client.responses.inputTokens
        .count(this.#input(request),{signal:request.signal}).withResponse()
      if(request_id)onRequestId?.(request_id)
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

  #terminal(response: Response, accounting?: RequestAccounting) {
    this.#usage(response, accounting?.onUsage)
    const parts = Array.isArray(response?.output) ? response.output.flatMap((item) => item.type === 'message' && Array.isArray(item.content)
      ? item.content : []) : []
    switch (response?.status) {
      case 'completed':
        if (parts.some((part) => part.type === 'refusal')) {
          accounting?.onCompletion?.({ state: 'refused' })
          throw new ProviderError('provider_refused')
        }
        accounting?.onCompletion?.({ state: 'completed' })
        return parts.flatMap((part) => part.type === 'output_text' ? [part.text] : []).join('')
      case 'incomplete': {
        const reason = incompleteReason(response.incomplete_details)
        accounting?.onCompletion?.({ state: 'incomplete', reason })
        throw new ProviderError(incompleteError(reason))
      }
      case 'failed':
        accounting?.onCompletion?.({ state: 'failed' })
        throw new ProviderError(failedError(response.error?.code))
      case 'cancelled':
        accounting?.onCompletion?.({ state: 'cancelled' })
        throw new ProviderError('provider_incomplete')
      default:
        accounting?.onCompletion?.({ state: 'incomplete', reason: 'other' })
        throw new ProviderError('provider_incomplete')
    }
  }

  async *stream(request: ModelRequest, accounting?: RequestAccounting) {
    const headers = accounting ? { 'X-Client-Request-Id': accounting.clientRequestId } : undefined
    try {
      if (request.structured) {
        const { data, request_id: requestId } = await this.#client.responses.create({
          ...this.#generation(request), stream: false,
        }, { signal: request.signal, headers }).withResponse()
        if (requestId) accounting?.onRequestId(requestId)
        yield this.#terminal(data, accounting)
        return
      }
      const { data: events, request_id: requestId } = await this.#client.responses.create({
        ...this.#generation(request), stream: true,
      }, { signal: request.signal, headers }).withResponse()
      if (requestId) accounting?.onRequestId(requestId)
      for await (const event of events) {
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') yield event.delta
        if (event.type === 'response.completed') {
          this.#usage(event.response, accounting?.onUsage)
          accounting?.onCompletion?.({ state: 'completed' })
          return
        }
        if (event.type === 'response.incomplete' || event.type === 'response.failed') {
          this.#usage(event.response, accounting?.onUsage)
          if (event.type === 'response.incomplete') {
            const reason = incompleteReason(event.response?.incomplete_details)
            accounting?.onCompletion?.({ state: 'incomplete', reason })
            throw new ProviderError(incompleteError(reason))
          }
          accounting?.onCompletion?.({ state: 'failed' })
          throw new ProviderError(failedError(event.response?.error?.code))
        }
        if (event.type === 'error') throw new ProviderError(failedError(event.code))
      }
      throw new ProviderError('provider_connection')
    } catch (error) {
      if (request.signal.aborted) throw error
      if (error instanceof OpenAI.APIError && error.requestID) accounting?.onRequestId(error.requestID)
      upstreamError(error)
    }
  }
}
