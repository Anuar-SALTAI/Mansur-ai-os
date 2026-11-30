import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MockProvider } from '../server/providers/mock.ts'
import { ProviderError, type ModelProvider, type ModelRequest } from '../server/providers/model.ts'
import { OpenAIProvider } from '../server/providers/openai.ts'

function input(signal = new AbortController().signal): ModelRequest {
  return {
    instructions: 'Synthetic test persona',
    locale: 'kk',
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
      service_tier: 'default', prompt_cache_options: { ttl: '30m' }, max_output_tokens: 1400,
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
  for (const [status, code] of [[401, 'provider_auth'], [429, 'provider_rate_limit'], [503, 'provider_unavailable']] as const) {
    const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async () => new Response(
      JSON.stringify({ error: { message: 'Remote message containing synthetic-test-key' } }),
      { status, headers: { 'Content-Type': 'application/json' } },
    ))
    await assert.rejects(collect(provider), (error) => error instanceof ProviderError && error.message === code)
  }
})

test('OpenAI adapter detects streams without a terminal completion', async () => {
  const provider = new OpenAIProvider('synthetic-test-key', 'synthetic-model', async () => new Response(
    'data: {"type":"response.output_text.delta","delta":"fragment"}\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  await assert.rejects(collect(provider), { message: 'provider_incomplete' })
})
