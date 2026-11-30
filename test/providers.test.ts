import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MockProvider } from '../server/providers/mock.ts'
import { ProviderError, type ModelProvider, type ModelRequest } from '../server/providers/model.ts'
import { OpenAIProvider } from '../server/providers/openai.ts'

function input(signal = new AbortController().signal): ModelRequest {
  return {
    instructions: 'Synthetic test persona',
    locale: 'kk',
    maxOutputTokens: 4_096,
    messages: [{ role: 'user', content: 'Сәлем, Мансұр' }],
    signal,
  }
}

async function collect(provider: ModelProvider, request = input()) {
  const chunks: string[] = []
  for await (const chunk of provider.stream(request)) chunks.push(chunk)
  return chunks
}

test('MockProvider implements the contract and returns multiple Kazakh chunks', async () => {
  const chunks = await collect(new MockProvider())
  assert.ok(chunks.length > 2)
  assert.match(chunks.join(''), /Сұрауыңыз қабылданды/)
})

test('MockProvider responds to cancellation', async () => {
  const controller = new AbortController()
  const stream = new MockProvider().stream(input(controller.signal))
  assert.equal((await stream.next()).done, false)
  controller.abort()
  await assert.rejects(stream.next(), { name: 'AbortError' })
})

test('OpenAI adapter uses configured Responses model and streams text without provider storage', async () => {
  const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async (url, options) => {
    assert.equal(String(url), 'https://api.openai.com/v1/responses')
    assert.equal(options?.redirect, 'error')
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer synthetic-test-key')
    assert.deepEqual(JSON.parse(String(options?.body)), {
      model: 'synthetic-model', instructions: input().instructions, input: input().messages,
      reasoning: { effort: 'none' }, stream: true, store: false, background: false,
      service_tier: 'default', prompt_cache_options: { ttl: '30m' }, max_output_tokens: 4096,
    })
    const events = [
      { type: 'response.output_text.delta', delta: 'Сәлем' },
      { type: 'response.output_text.delta', delta: '!' },
      { type: 'response.completed' },
    ]
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  assert.deepEqual(await collect(provider), ['Сәлем', '!'])
})

test('OpenAI adapter maps HTTP failures without exposing the upstream response', async () => {
  for (const [status, code] of [[401, 'provider_auth'], [429, 'provider_rate_limit'], [504, 'timeout'], [503, 'provider_unavailable']] as const) {
    const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async () => new Response(
      JSON.stringify({ error: { message: 'Remote message containing synthetic-test-key' } }),
      { status, headers: { 'Content-Type': 'application/json' } },
    ))
    await assert.rejects(collect(provider), (error) => error instanceof ProviderError && error.message === code)
  }
})

test('OpenAI adapter detects network interruption when the stream ends without a terminal event', async () => {
  const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async () => new Response(
    'data: {"type":"response.output_text.delta","delta":"fragment"}\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  await assert.rejects(collect(provider), { message: 'provider_connection' })
})

test('OpenAI maps recognized incomplete reasons and preserves unknown ones as incomplete', async () => {
  for (const [reason, expected] of [
    ['max_output_tokens', 'output_token_limit'],
    ['max_messages', 'provider_message_limit'],
    ['content_filter', 'provider_filtered'],
    ['future_reason', 'provider_incomplete'],
  ]) {
    const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async () => {
      const terminal = { type: 'response.incomplete', response: { incomplete_details: { reason } } }
      return new Response(`data: ${JSON.stringify(terminal)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    await assert.rejects(collect(provider), { message: expected })
  }
})

test('OpenAI fetch failure reports a connection error without exposing or retrying the transport', async () => {
  let calls = 0
  const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async () => {
    calls++
    throw new TypeError('synthetic transport details')
  })
  await assert.rejects(collect(provider), { message: 'provider_connection' })
  assert.equal(calls, 1)
})

test('a provider policy stop is distinct from a transport failure', async () => {
  const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async () => {
    const terminal = { type: 'response.failed', response: { error: { code: 'misalignment_policy_violation' } } }
    return new Response(`data: ${JSON.stringify(terminal)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  })
  await assert.rejects(collect(provider), { message: 'provider_filtered' })
})
