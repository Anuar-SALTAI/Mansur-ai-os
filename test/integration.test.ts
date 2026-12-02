import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { test, type TestContext } from 'node:test'
import { API, type CloudConsentMode, type Conversation, type ConversationDetail, type ConversationPage, type Settings, type TurnEvent } from '../shared/protocol.ts'
import { MansurCore } from '../server/core.ts'
import { HOST, integrationApi } from '../server/http.ts'
import { Memory } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { OpenAIProvider } from '../server/providers/openai.ts'
import { ModelRouter, type CloudRoute } from '../server/providers/router.ts'
import type { ModelProvider } from '../server/providers/model.ts'

const passphrase = 'synthetic local passphrase'
async function budgetRefusal(result: Response | undefined) {
  assert.ok(result)
  assert.equal(result.status, 409)
  const failure = await result.json() as {
    error: string; budget: { stage: string; scope: string; requiredNanos: number; availableNanos: number }
  }
  assert.equal(failure.error, 'budget_limit')
  assert.equal(failure.budget.stage, 'text')
  assert.ok(['request', 'day', 'month'].includes(failure.budget.scope))
  assert.ok(failure.budget.requiredNanos > failure.budget.availableNanos && failure.budget.availableNanos >= 0)
}

const message = 'Проверка истории'
const fake = { async *stream() { yield 'Часть 1. '; yield 'Часть 2.' } } satisfies ModelProvider

async function fixture(t: TestContext, {
  path = ':memory:', provider = fake, timeout = 2000, cloud = [],
}: { path?: string; provider?: ModelProvider; timeout?: number; cloud?: CloudRoute[] } = {}) {
  const memory = new Memory(path)
  memory.recoverInterrupted()
  const audit: string[] = []
  const core = new MansurCore(memory, new ModelRouter(provider, cloud), timeout)
  const server = integrationApi({ core: () => core, password: passphrase, audit: (event) => audit.push(event) })
  server.listen(0, HOST)
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  assert.equal(address.address, HOST)
  const origin = `http://${HOST}:${address.port}`
  let open = true
  const close = async () => {
    if (!open) return
    open = false
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    memory.close()
  }
  t.after(close)

  async function call(pathname: string, options: { method?: string; body?: unknown; token?: string; from?: string } = {}) {
    const headers = new Headers()
    if (options.from !== '') headers.set('Origin', options.from ?? origin)
    if (options.token) headers.set('Authorization', `Bearer ${options.token}`)
    if (options.body !== undefined) headers.set('Content-Type', 'application/json')
    return fetch(origin + API + pathname, {
      method: options.method, headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
  }

  async function signIn() {
    const res = await call('/session', { method: 'POST', body: { password: passphrase } })
    assert.equal(res.status, 201)
    return (await res.json() as { token: string }).token
  }

  async function create(token: string) {
    const res = await call('/conversations', { method: 'POST', token })
    assert.equal(res.status, 201)
    return (await res.json() as Conversation).id
  }

  const send = (token: string, id: string, turnId: string, text = message, cloudConsent = false) =>
    call(`/conversations/${id}/turns`, { method: 'POST', token, body: { turnId, text, locale: 'ru', cloudConsent } })

  return { call, signIn, create, send, close, address, audit }
}

function events(text: string): TurnEvent[] {
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as TurnEvent)
}

test('local API authenticates and verifies loopback Host and exact Origin', async (t) => {
  const { call, signIn, address, audit } = await fixture(t)
  assert.equal((await call('/conversations')).status, 401)
  assert.equal((await call('/conversations', { method: 'POST' })).status, 401)
  assert.equal((await call('/session', { method: 'POST', body: { password: 'wrong' } })).status, 401)
  assert.equal((await call('/session', { method: 'POST', from: '', body: { password: passphrase } })).status, 403)
  assert.equal((await call('/session', { method: 'POST', from: 'https://example.invalid', body: { password: passphrase } })).status, 403)

  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request({ host: HOST, port: address.port, path: API + '/provider', headers: { Host: 'example.invalid' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(hostStatus, 403)

  const token = await signIn()
  const valid = await call('/provider', { token })
  assert.equal(valid.status, 200)
  assert.deepEqual(await valid.json(), { provider: 'mock', state: 'local' })
  assert.equal(valid.headers.get('cache-control'), 'no-store')
  assert.match(valid.headers.get('permissions-policy') ?? '', /camera=\(\), microphone=\(self\)/)
  assert.ok(!valid.headers.has('access-control-allow-origin'))
  assert.equal((await call('/provider', { token: 'incorrect' })).status, 401)
  assert.equal((await call('/provider', { token, from: 'http://127.0.0.1:3000' })).status, 403)
  assert.deepEqual(audit, ['login_ok'])
})

test('login attempts and HTTP body size are bounded', async (t) => {
  const { call } = await fixture(t)
  const huge = await call('/session', { method: 'POST', body: { password: 'x'.repeat(25_000) } })
  assert.equal(huge.status, 413)
  assert.equal(huge.headers.get('connection'), 'close')
  for (let i = 0; i < 8; i++) {
    assert.equal((await call('/session', { method: 'POST', body: { password: 'incorrect' } })).status, 401)
  }
  assert.equal((await call('/session', { method: 'POST', body: { password: passphrase } })).status, 429)
})

test('MockProvider streams and stores scoped events and rejects duplicate turn IDs', async (t) => {
  const { call, signIn, create, send } = await fixture(t, { provider: new MockProvider() })
  const token = await signIn()
  const conversationId = await create(token)
  const turnId = randomUUID()
  const response = await send(token, conversationId, turnId)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Content-Type') ?? '', /application\/x-ndjson/)
  const stream = events(await response.text())
  assert.equal(stream[0].type, 'started')
  assert.ok(stream.filter((event) => event.type === 'delta').length > 1)
  assert.deepEqual(stream.at(-1), { type: 'finished', conversationId, turnId, status: 'completed', error: null })
  assert.ok(stream.every((event) => event.conversationId === conversationId && event.turnId === turnId))
  assert.equal((await send(token, conversationId, turnId)).status, 409)
  const detail = await (await call(`/conversations/${conversationId}`, { token })).json() as ConversationDetail
  assert.equal(detail.turns.length, 1)
  assert.match(detail.turns[0].output, /локальный тестовый режим/)
})

test('cancellation discards late output and releases the next dialogue', async (t) => {
  let release = () => {}
  const wait = new Promise<void>((resolve) => { release = resolve })
  const provider = {
    async *stream({ messages }) {
      if (messages.at(-1)?.content === 'first') {
        yield 'first part'
        await wait
        yield 'late text'
      } else {
        yield 'second answer'
      }
    },
  } satisfies ModelProvider
  const { call, signIn, create, send } = await fixture(t, { provider })
  t.after(release)
  const token = await signIn()
  const first = await create(token)
  const second = await create(token)
  const turnId = randomUUID()
  const response = await send(token, first, turnId, 'first')
  assert.ok(response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  while (!text.includes('first part')) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    text += decoder.decode(value, { stream: true })
  }
  assert.equal((await call(`/conversations/${first}`, { method: 'DELETE', token })).status, 409)
  assert.equal((await call(`/conversations/${second}/turns/${turnId}/cancel`, { method: 'POST', token })).status, 404)
  assert.equal((await call(`/conversations/${first}/turns/${turnId}/cancel`, { method: 'POST', token })).status, 204)
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  assert.deepEqual(events(text).at(-1), { type: 'finished', conversationId: first, turnId, status: 'cancelled', error: null })
  release()
  assert.doesNotMatch(text, /late text/)
  const secondText = await (await send(token, second, randomUUID(), 'second')).text()
  assert.match(secondText, /second answer/)
  assert.doesNotMatch(secondText, /late text|first part/)
  const detail = await (await call(`/conversations/${first}`, { token })).json() as ConversationDetail
  assert.equal(detail.turns[0].status, 'cancelled')
  assert.equal(detail.turns[0].output, 'first part')
})

test('history survives restart and deletion removes the conversation and its turns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mansur-test-'))
  const path = join(dir, 'memory.sqlite')
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const first = await fixture(t, { path })
  const token = await first.signIn()
  const id = await first.create(token)
  assert.match(await (await first.send(token, id, randomUUID())).text(), /Часть 2/)
  await first.close()
  const second = await fixture(t, { path })
  const newToken = await second.signIn()
  assert.equal((await second.call('/conversations', { token })).status, 401)
  const list = await (await second.call('/conversations', { token: newToken })).json() as ConversationPage
  assert.equal(list.conversations[0].id, id)
  const history = await (await second.call(`/conversations/${id}`, { token: newToken })).json() as ConversationDetail
  assert.equal(history.turns[0].input, message)
  assert.equal(history.turns[0].output, 'Часть 1. Часть 2.')
  assert.equal((await second.call(`/conversations/${id}`, { method: 'DELETE', token: newToken })).status, 204)
  assert.equal((await second.call(`/conversations/${id}`, { token: newToken })).status, 404)
  await second.close()
  const memory = new Memory(path)
  assert.equal(memory.getTurn(id, history.turns[0].id), undefined)
  memory.close()
})

test('restart marks active turns interrupted and releases their slot', () => {
  const memory = new Memory(':memory:')
  try {
    const { id } = memory.create('local-owner')
    const turnId = randomUUID()
    memory.start('local-owner', id, turnId, 'fixture', 'kk', '1.0.0')
    memory.recoverInterrupted()
    assert.equal(memory.getTurn(id, turnId)?.status, 'interrupted')
    memory.start('local-owner', id, randomUUID(), 'next fixture', 'kk', '1.0.0')
  } finally {
    memory.close()
  }
})

test('provider failures do not disclose secrets in responses, history or audit events', async (t) => {
  const marker = 'synthetic-internal-secret'
  const provider = { async *stream() { yield 'first piece'; throw new Error(marker) } } satisfies ModelProvider
  const { call, signIn, create, send, audit } = await fixture(t, { provider })
  const token = await signIn()
  const id = await create(token)
  const text = await (await send(token, id, randomUUID())).text()
  const stored = await (await call(`/conversations/${id}`, { token })).text()
  for (const value of [marker, passphrase, token]) {
    for (const output of [text, stored, audit.join(' ')]) assert.ok(!output.includes(value))
  }
  assert.match(text, /"status":"failed","error":"provider_unavailable"/)
  assert.match(stored, /provider_unavailable/)
})

test('a stalled provider reaches the turn deadline', async (t) => {
  const provider = {
    async *stream({ signal }) {
      await once(signal, 'abort')
      yield 'outside deadline'
    },
  } satisfies ModelProvider
  const { signIn, create, send } = await fixture(t, { provider, timeout: 50 })
  const token = await signIn()
  const id = await create(token)
  const text = await (await send(token, id, randomUUID())).text()
  assert.match(text, /"status":"failed","error":"timeout"/)
  assert.doesNotMatch(text, /outside deadline/)
})

test('Claude and old capabilities are absent from the install and runtime', async (t) => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')) as { packages: Record<string, unknown> }
  assert.ok(!Object.keys(lock.packages).some((name) => /anthropic|claude|mcp|kokoro/i.test(name)))
  const { call, signIn } = await fixture(t)
  const token = await signIn()
  for (const path of ['/tools', '/file', '/img', '/media', '/capture', '/mcp', '/shell']) {
    assert.equal((await call(path, { token })).status, 404)
  }
})

test('context keeps completed pairs in order and isolates a different conversation', async (t) => {
  const requests: string[][] = []
  const provider = {
    async *stream({ messages }) {
      requests.push(messages.map(({ content }) => content))
      yield 'answer'
    },
  } satisfies ModelProvider
  const { signIn, create, send } = await fixture(t, { provider })
  const token = await signIn()
  const first = await create(token)
  const second = await create(token)
  await (await send(token, first, randomUUID(), 'first')).text()
  await (await send(token, second, randomUUID(), 'second')).text()
  await (await send(token, first, randomUUID(), 'follow up')).text()
  assert.deepEqual(requests, [['first'], ['second'], ['first', 'answer', 'follow up']])
})

test('conversation history pagination can reach older conversations and turns', () => {
  const memory = new Memory(':memory:')
  try {
    const owner = 'local-owner'
    const first = memory.create(owner)
    for (let i = 0; i < 50; i++) memory.create(owner)
    const recent = memory.list(owner)
    assert.equal(recent.hasOlder, true)
    assert.deepEqual(memory.list(owner, recent.conversations.at(-1)?.id).conversations.map(({ id }) => id), [first.id])
    for (let i = 0; i < 51; i++) {
      const turnId = randomUUID()
      memory.start(owner, first.id, turnId, `input ${i}`, 'ru', '1.0.0')
      memory.finish(first.id, turnId, 'answer', 'completed', null)
    }
    const detail = memory.detail(owner, first.id)
    assert.equal(detail?.hasOlder, true)
    const older = memory.detail(owner, first.id, detail?.turns[0].id)
    assert.deepEqual(older?.turns.map(({ input }) => input), ['input 0'])
    assert.equal(older?.hasOlder, false)
    assert.equal(memory.detail('other-user', first.id), undefined)
  } finally {
    memory.close()
  }
})

const luna = 'gpt-6-luna'
const terra = 'gpt-6.1-terra'

function localOpenAI(transport: typeof fetch, models = [luna]): CloudRoute[] {
  return models.map((id) => ({ id, provider: 'openai', client: new OpenAIProvider('synthetic-test-key', id, transport) }))
}

function tokenCount(count = 100) {
  return Response.json({ object: 'response.input_tokens', input_tokens: count })
}

function completion(model: string, { incomplete = false, usage = true } = {}) {
  const result = {
    model, service_tier: 'default',
    usage: usage ? {
      input_tokens: 100, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 10,
        cache_write_tokens_details: { ttl_30m_tokens: 10, ttl_12h_tokens: 0 } },
      output_tokens: 40, output_tokens_details: { reasoning_tokens: 15 }, total_tokens: 140,
    } : null,
  }
  const stream = [
    { type: 'response.output_text.delta', delta: 'Облачный ответ' },
    { type: incomplete ? 'response.incomplete' : 'response.completed', response: result },
  ]
  return new Response(stream.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream', 'X-Request-Id': 'req_synthetic_reference' },
  })
}

test('cloud is opt-in per new dialogue and request, with isolated history and metered model choice', async (t) => {
  const calls: { path: string; model: string; input: { role: string; content: string }[] }[] = []
  const cloud = localOpenAI(async (url, init) => {
    const { pathname } = new URL(String(url))
    const { model, input } = JSON.parse(String(init?.body))
    calls.push({ path: pathname, model, input })
    if (pathname.endsWith('/input_tokens')) return tokenCount()
    assert.match(new Headers(init?.headers).get('X-Client-Request-Id') ?? '', /^[\da-f-]{36}$/)
    return completion(model)
  }, [luna, terra])
  const { call, signIn, create, send, audit } = await fixture(t, { cloud })
  const token = await signIn()
  assert.equal((await call('/settings')).status, 401)
  const initial = await (await call('/settings', { token })).json() as Settings
  assert.equal(initial.cloud, 'unchecked')
  assert.deepEqual(initial.models.map(({ id }) => id), ['mock', luna, terra])
  assert.equal(initial.billing.limits.monthCents, 500)

  async function createCloud(model: string, cloudConsent: boolean) {
    return call('/conversations', { method: 'POST', token, body: { model, cloudConsent } })
  }

  const local = await create(token)
  await (await send(token, local, randomUUID(), 'Условный локальный текст')).text()
  assert.equal((await createCloud(terra, false)).status, 403)
  assert.equal((await createCloud('unlisted', true)).status, 400)
  assert.equal(calls.length, 0)

  const thread = await (await createCloud(terra, true)).json() as Conversation
  assert.equal(thread.model, terra)
  assert.equal((await send(token, thread.id, randomUUID(), 'Тест', false)).status, 403)
  assert.equal(calls.length, 0)

  const turn = randomUUID()
  const reply = await send(token, thread.id, turn, 'Условный облачный текст', true)
  assert.match(await reply.text(), /"status":"completed"/)
  assert.deepEqual(calls.map(({ path, model }) => [path, model]),
    [['/v1/responses/input_tokens', terra], ['/v1/responses', terra]])
  assert.deepEqual(calls[0].input, [{ role: 'user', content: 'Условный облачный текст' }])
  assert.deepEqual(calls[0].input, calls[1].input)
  assert.equal((await send(token, thread.id, turn, 'Повтор', true)).status, 409)
  const report = await (await call('/settings', { token })).json() as Settings
  assert.equal(report.cloud, 'available')
  assert.equal(report.billing.day.costNanos, 283500)
  assert.deepEqual(report.billing.month.usage, { input: 100, cached: 20, cacheWrite30m: 10, cacheWrite12h: 0, output: 40, reasoning: 15 })
  assert.doesNotMatch(JSON.stringify({ report, audit }), /synthetic-test-key|Условный облачный текст/)
  assert.equal(report.billing.last?.costNanos, 283500)

  const next = await (await createCloud(luna, true)).json() as Conversation
  await (await send(token, next.id, randomUUID(), 'Другой облачный диалог', true)).text()
  assert.deepEqual(calls.at(-1)?.input, [{ role: 'user', content: 'Другой облачный диалог' }])
  assert.equal(calls.at(-1)?.model, luna)
})

test('unpriced routes and disabled OpenAI block calls; authenticated limits can be changed', async (t) => {
  const { call, signIn, send } = await fixture(t, { cloud: [
    { id: luna, provider: 'openai', client: null },
    ...localOpenAI(async () => { assert.fail('No upstream call allowed') }, ['unpriced-fixture']),
  ] })
  const token = await signIn()
  const disabled = await call('/conversations', { method: 'POST', token, body: { model: luna, cloudConsent: true } })
  assert.deepEqual(await disabled.json(), { error: 'cloud_disabled' })
  const thread = await (await call('/conversations', {
    method: 'POST', token, body: { model: 'unpriced-fixture', cloudConsent: true },
  })).json() as Conversation
  const blocked = await send(token, thread.id, randomUUID(), 'Тест', true)
  assert.deepEqual(await blocked.json(), { error: 'price_unknown' })
  const limits = { requestCents: 3, dayCents: 9, monthCents: 25 }
  assert.equal((await call('/settings', { method: 'PUT', body: limits })).status, 401)
  assert.equal((await call('/settings', { method: 'PUT', token, body: limits, from: 'https://example.invalid' })).status, 403)
  assert.equal((await call('/settings', { method: 'PUT', token, body: { ...limits, dayCents: -1 } })).status, 400)
  assert.deepEqual(((await (await call('/settings', { method: 'PUT', token, body: limits })).json()) as Settings).billing.limits, limits)
})

test('concurrent connections cannot exceed the budget; the committed reservation precedes generation', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mansur-finance-'))
  const path = join(directory, 'history.sqlite')
  const countsReady = Promise.withResolvers<void>()
  const complete = Promise.withResolvers<void>()
  let counts = 0
  let generations = 0
  const cloud = localOpenAI(async (url) => {
    if (String(url).endsWith('/input_tokens')) {
      if (++counts === 2) countsReady.resolve()
      await countsReady.promise
      return tokenCount(20_000)
    }
    generations++
    await complete.promise
    return completion(luna)
  })
  const a = await fixture(t, { path, cloud })
  const b = await fixture(t, { path, cloud })
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const ta = await a.signIn()
  const tb = await b.signIn()
  const limits = { requestCents: 1, dayCents: 1, monthCents: 1 }
  await a.call('/settings', { method: 'PUT', token: ta, body: limits })
  const createCloud = async (client: typeof a, token: string) =>
    await (await client.call('/conversations', { method: 'POST', token, body: { model: luna, cloudConsent: true } })).json() as Conversation
  const [one, two] = await Promise.all([createCloud(a, ta), createCloud(b, tb)])
  try {
    const replies = await Promise.all([
      a.send(ta, one.id, randomUUID(), 'Один', true),
      b.send(tb, two.id, randomUUID(), 'Два', true),
    ])
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 409])
    assert.equal(generations, 1)
    await budgetRefusal(replies.find((reply) => reply.status === 409))
    const report = await (await b.call('/settings', { token: tb })).json() as Settings
    assert.equal(report.billing.pendingNanos, 7_048_000)
    assert.equal(report.billing.remainingNanos, 2_952_000)
    complete.resolve()
    await replies.find((reply) => reply.status === 200)?.text()
  } finally {
    complete.resolve()
  }
})

test('insufficient per-request, day or month budget blocks paid generation', async (t) => {
  const cloud = localOpenAI(async (url) => {
    assert.match(String(url), /input_tokens$/)
    return tokenCount(24_000)
  }, [terra])
  const { call, signIn, send } = await fixture(t, { cloud })
  const token = await signIn()
  const thread = await (await call('/conversations', {
    method: 'POST', token, body: { model: terra, cloudConsent: true },
  })).json() as Conversation
  for (const key of ['requestCents', 'dayCents', 'monthCents']) {
    const limits = { requestCents: 9, dayCents: 9, monthCents: 9, [key]: 8 }
    assert.equal((await call('/settings', { method: 'PUT', token, body: limits })).status, 200)
    await budgetRefusal(await send(token, thread.id, randomUUID(), 'Тест', true))
  }
})

test('known upstream rejections release a reservation; failures with unknown usage retain it without retry', async (t) => {
  let generationCalls = 0
  const outcomes = [401, 404, 429, 503, 'incomplete', 'usage-missing']
  const cloud = localOpenAI(async (url) => {
    if (String(url).endsWith('/input_tokens')) return tokenCount()
    const outcome = outcomes[generationCalls++]
    if (outcome === 'incomplete') return completion(luna, { incomplete: true })
    if (outcome === 'usage-missing') return completion(luna, { usage: false })
    return Response.json({ error: { code: outcome === 429 ? 'insufficient_quota' : null, message: 'synthetic-test-key' } },
      { status: Number(outcome) })
  })
  const { call, signIn, send, audit } = await fixture(t, { cloud })
  const token = await signIn()
  const thread = await (await call('/conversations', {
    method: 'POST', token, body: { model: luna, cloudConsent: true },
  })).json() as Conversation
  for (const error of ['provider_auth', 'provider_model', 'provider_quota', 'provider_unavailable', 'provider_incomplete', null]) {
    const text = await (await send(token, thread.id, randomUUID(), 'Тест', true)).text()
    assert.match(text, new RegExp(error ? `"error":"${error}"` : '"status":"completed"'))
    assert.doesNotMatch(text, /synthetic-test-key/)
  }
  assert.equal(generationCalls, outcomes.length)
  const { billing } = await (await call('/settings', { token })).json() as Settings
  assert.equal(billing.pending.length, 2)
  assert.equal(billing.pendingNanos, 4_146_000)
  assert.equal(billing.day.costNanos, 28450)
  assert.equal(billing.pending.at(-1)?.providerRequestId, 'req_synthetic_reference')
  assert.doesNotMatch(JSON.stringify({ billing, audit }), /synthetic-test-key/)
  const id = billing.pending[0].id
  assert.equal((await call('/billing/reconcile', { method: 'POST', token, body: { id, costNanos: 0 } })).status, 400)
  const reconciled = await call('/billing/reconcile', {
    method: 'POST', token, body: { id, costNanos: 900, verified: true },
  })
  assert.equal(reconciled.status, 200)
  const after = (await reconciled.json() as Settings).billing
  assert.equal(after.pendingNanos, 2_073_000)
  assert.equal(after.day.costNanos, 29_350)
})

test('cloud cancellation keeps the reservation and releases the turn slot', async (t) => {
  const dispatched = Promise.withResolvers<void>()
  const cloud = localOpenAI(async (url, options) => {
    if (String(url).endsWith('/input_tokens')) return tokenCount()
    dispatched.resolve()
    await once(options!.signal!, 'abort')
    throw new DOMException('aborted', 'AbortError')
  })
  const { call, signIn, send, create } = await fixture(t, { cloud })
  const token = await signIn()
  const thread = await (await call('/conversations', {
    method: 'POST', token, body: { model: luna, cloudConsent: true },
  })).json() as Conversation
  const turn = randomUUID()
  const active = await send(token, thread.id, turn, 'Тест', true)
  await dispatched.promise
  assert.equal((await call(`/conversations/${thread.id}/turns/${turn}/cancel`, { method: 'POST', token })).status, 204)
  assert.match(await active.text(), /"status":"cancelled"/)
  const report = await (await call('/settings', { token })).json() as Settings
  assert.equal(report.billing.pendingNanos, 2_073_000)
  assert.equal(report.billing.pending.length, 1)
  assert.match(await (await send(token, await create(token), randomUUID())).text(), /"status":"completed"/)
})

type ClientFixture = Awaited<ReturnType<typeof fixture>>

async function cloudConversation(client: ClientFixture, token: string) {
  const response = await client.call('/conversations', {
    method: 'POST', token, body: { model: luna, cloudConsent: true },
  })
  assert.equal(response.status, 201)
  return await response.json() as Conversation
}

function consentMode(client: ClientFixture, token: string, mode: CloudConsentMode, confirmed = false) {
  return client.call('/settings/cloud-consent', { method: 'PUT', token, body: { mode, confirmed } })
}

function dialogueConsent(client: ClientFixture, token: string, id: string, allowed: boolean) {
  return client.call(`/conversations/${id}/cloud-consent`, { method: 'PUT', token, body: { allowed } })
}

test('dialogue consent is granted explicitly, stays in one cloud dialogue and can be revoked', async (t) => {
  const calls: string[][] = []
  const cloud = localOpenAI(async (url, init) => {
    const input = JSON.parse(String(init?.body)).input as { content: string }[]
    calls.push(input.map(({ content }) => content))
    return String(url).endsWith('/input_tokens') ? tokenCount() : completion(luna)
  })
  const client = await fixture(t, { cloud })
  const token = await client.signIn()
  const otherToken = await client.signIn()
  const settings = await (await client.call('/settings', { token })).json() as Settings
  assert.equal(settings.cloudConsentMode, 'per-message')
  const first = await cloudConversation(client, token)
  const second = await cloudConversation(client, token)
  const local = await client.create(token)
  await (await client.send(token, local, randomUUID(), 'История локального диалога')).text()
  assert.equal((await dialogueConsent(client, token, first.id, true)).status, 403)
  assert.equal((await consentMode(client, token, 'per-conversation')).status, 200)
  assert.equal((await dialogueConsent(client, '', first.id, true)).status, 401)
  assert.equal((await dialogueConsent(client, token, local, true)).status, 404)
  assert.equal((await dialogueConsent(client, token, randomUUID(), true)).status, 404)
  assert.deepEqual(await (await client.send(token, first.id, randomUUID(), 'Не подтверждён', true)).json(), { error: 'cloud_consent' })
  assert.equal(calls.length, 0)

  const allowed = await dialogueConsent(client, token, first.id, true)
  assert.deepEqual(await allowed.json(), { cloudTextAllowed: true })
  const again = await consentMode(client, token, 'per-conversation')
  assert.equal(again.status, 200)
  const firstReply = await client.send(token, first.id, randomUUID(), 'Первый текст')
  assert.match(await firstReply.text(), /"status":"completed"/)
  const secondReply = await client.send(otherToken, first.id, randomUUID(), 'Второй текст')
  assert.match(await secondReply.text(), /"status":"completed"/)
  assert.deepEqual(calls, [
    ['Первый текст'], ['Первый текст'],
    ['Первый текст', 'Облачный ответ', 'Второй текст'],
    ['Первый текст', 'Облачный ответ', 'Второй текст'],
  ])
  assert.deepEqual(await (await client.send(token, second.id, randomUUID())).json(), { error: 'cloud_consent' })
  assert.deepEqual(await (await dialogueConsent(client, otherToken, first.id, false)).json(), { cloudTextAllowed: false })
  assert.deepEqual(await (await client.send(token, first.id, randomUUID())).json(), { error: 'cloud_consent' })
  assert.equal(calls.length, 4)
})

test('standing consent is explicit, revocable, and preserves local isolation and budget enforcement', async (t) => {
  const calls: string[][] = []
  const cloud = localOpenAI(async (url, init) => {
    const input = JSON.parse(String(init?.body)).input as { content: string }[]
    calls.push(input.map(({ content }) => content))
    return String(url).endsWith('/input_tokens') ? tokenCount() : completion(luna)
  })
  const client = await fixture(t, { cloud })
  const token = await client.signIn()
  const first = await cloudConversation(client, token)
  const modeRequest = { mode: 'always', confirmed: true }
  assert.equal((await client.call('/settings/cloud-consent', { method: 'PUT', body: modeRequest })).status, 401)
  assert.equal((await client.call('/settings/cloud-consent', { method: 'PUT', token, body: modeRequest, from: 'https://example.invalid' })).status, 403)
  assert.equal((await client.call('/settings/cloud-consent', { method: 'PUT', token, body: { mode: '*' } })).status, 400)
  assert.deepEqual(await (await consentMode(client, token, 'always')).json(), { error: 'cloud_consent' })
  assert.equal((await consentMode(client, token, 'per-conversation')).status, 200)
  assert.equal((await dialogueConsent(client, token, first.id, true)).status, 200)
  assert.equal((await consentMode(client, token, 'always', true)).status, 200)
  const local = await client.create(token)
  assert.match(await (await client.send(token, local, randomUUID(), 'Локальная история')).text(), /"status":"completed"/)
  assert.equal((await client.call('/tools', { token })).status, 404)
  const newCloud = await cloudConversation(client, token)
  assert.match(await (await client.send(token, newCloud.id, randomUUID(), 'Только облачный ввод')).text(), /"status":"completed"/)
  assert.deepEqual(calls, [['Только облачный ввод'], ['Только облачный ввод']])
  const blockedLimits = { requestCents: 0, dayCents: 100, monthCents: 500 }
  assert.equal((await client.call('/settings', { method: 'PUT', token, body: blockedLimits })).status, 200)
  await budgetRefusal(await client.send(token, first.id, randomUUID()))
  assert.equal(calls.length, 2)
  assert.equal((await consentMode(client, token, 'per-message')).status, 200)
  assert.equal((await client.send(token, newCloud.id, randomUUID())).status, 403)
  assert.equal((await consentMode(client, token, 'per-conversation')).status, 200)
  assert.deepEqual(await (await client.call(`/conversations/${first.id}/cloud-consent`, { token })).json(),
    { cloudTextAllowed: false })
  assert.equal((await client.send(token, first.id, randomUUID())).status, 403)
  assert.equal(calls.length, 2)
})

test('saved dialogue and standing consent survive restart without broadening either scope', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mansur-consent-'))
  const path = join(directory, 'history.sqlite')
  const cloud = localOpenAI(async (url) => String(url).endsWith('/input_tokens') ? tokenCount() : completion(luna))
  const firstServer = await fixture(t, { path, cloud })
  try {
    const firstToken = await firstServer.signIn()
    const first = await cloudConversation(firstServer, firstToken)
    const second = await cloudConversation(firstServer, firstToken)
    assert.equal((await consentMode(firstServer, firstToken, 'per-conversation')).status, 200)
    assert.equal((await dialogueConsent(firstServer, firstToken, first.id, true)).status, 200)
    await firstServer.close()

    const secondServer = await fixture(t, { path, cloud })
    try {
      const token = await secondServer.signIn()
      const configuration = await (await secondServer.call('/settings', { token })).json() as Settings
      assert.equal(configuration.cloudConsentMode, 'per-conversation')
      assert.match(await (await secondServer.send(token, first.id, randomUUID())).text(), /"status":"completed"/)
      assert.equal((await secondServer.send(token, second.id, randomUUID())).status, 403)
      assert.equal((await consentMode(secondServer, token, 'always', true)).status, 200)
    } finally {
      await secondServer.close()
    }
    const thirdServer = await fixture(t, { path, cloud })
    try {
      const token = await thirdServer.signIn()
      const configuration = await (await thirdServer.call('/settings', { token })).json() as Settings
      assert.equal(configuration.cloudConsentMode, 'always')
      assert.equal(configuration.billing.month.costNanos, 28450)
      assert.match(await (await thirdServer.send(token, second.id, randomUUID())).text(), /"status":"completed"/)
    } finally {
      await thirdServer.close()
    }
  } finally {
    await firstServer.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('revocation during token counting prevents generation and leaves no reservation', async (t) => {
  const counting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let generations = 0
  const cloud = localOpenAI(async (url) => {
    if (String(url).endsWith('/input_tokens')) {
      counting.resolve()
      await release.promise
      return tokenCount()
    }
    generations++
    return completion(luna)
  })
  const client = await fixture(t, { cloud, timeout: 5_000 })
  const token = await client.signIn()
  const secondToken = await client.signIn()
  const thread = await cloudConversation(client, token)
  assert.equal((await consentMode(client, token, 'per-conversation')).status, 200)
  assert.equal((await dialogueConsent(client, token, thread.id, true)).status, 200)
  const response = client.send(token, thread.id, randomUUID())
  try {
    await counting.promise
    assert.equal((await dialogueConsent(client, secondToken, thread.id, false)).status, 200)
  } finally {
    release.resolve()
  }
  assert.deepEqual(await (await response).json(), { error: 'cloud_consent' })
  const configuration = await (await client.call('/settings', { token })).json() as Settings
  assert.equal(generations, 0)
  assert.equal(configuration.billing.pendingNanos, 0)
  assert.equal(configuration.billing.day.costNanos, 0)
  const detail = await (await client.call(`/conversations/${thread.id}`, { token })).json() as ConversationDetail
  assert.equal(detail.turns.length, 0)
})

test('long partial output retains its cause and tail, with a separately metered continuation', async (t) => {
  const cutoff = 'Соңғы көрінген сөз тіркесі'
  const partial = 'Қазақша ұзын мәтін. '.repeat(2_000) + cutoff
  const requests: { instructions: string; input: { role: string; content: string }[]; max_output_tokens: number }[] = []
  const reserves: number[] = []
  const generationStarted = Promise.withResolvers<void>()
  const finishFirst = Promise.withResolvers<void>()
  let generations = 0
  const cloud = localOpenAI(async (url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    if (String(url).endsWith('/input_tokens')) return tokenCount(100)
    const first = ++generations === 1
    if (first) {
      generationStarted.resolve()
      await finishFirst.promise
    }
    const output = first ? partial : ' әрі қарай жалғасады.'
    const outputTokens = first ? 8192 : 100
    const stream = [
      { type: 'response.output_text.delta', delta: output },
      { type: first ? 'response.incomplete' : 'response.completed', response: {
        model: terra, service_tier: 'default',
        incomplete_details: first ? { reason: 'max_output_tokens' } : null,
        usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 },
          output_tokens: outputTokens, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 100 + outputTokens },
      } },
    ]
    return new Response(stream.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'Content-Type': 'text/event-stream' } })
  }, [terra])
  const client = await fixture(t, { cloud, timeout: 5_000 })
  const token = await client.signIn()
  const byPath = (path: string) => client.call(path, { token })
  const saveProfile = (profile: string) => client.call('/settings/reply-profile', { method: 'PUT', token, body: { profile } })
  assert.equal(((await (await byPath('/settings')).json()) as Settings).replyProfile, 'standard')
  assert.equal((await client.call('/settings/reply-profile', { method: 'PUT', body: { profile: 'deep' } })).status, 401)
  assert.equal((await saveProfile('unlimited')).status, 400)
  assert.equal((await saveProfile('detailed')).status, 200)
  const thread = await (await client.call('/conversations', { method: 'POST', token,
    body: { model: terra, cloudConsent: true } })).json() as Conversation
  const turnId = randomUUID()
  const turns = `/conversations/${thread.id}/turns`
  const firstBody = { turnId, text: 'Қазақша толық түсіндір', locale: 'kk', cloudConsent: true }
  const first = client.call(turns, { method: 'POST', token, body: firstBody })
  let firstReply: Response
  try {
    await generationStarted.promise
    const { billing } = await (await byPath('/settings')).json() as Settings
    reserves.push(billing.pendingNanos)
  } finally {
    finishFirst.resolve()
  }
  firstReply = await first
  const interrupted = events(await firstReply.text())
  assert.equal(interrupted.filter((event) => event.type === 'delta').map((event) => event.delta).join(''), partial)
  assert.deepEqual(interrupted.at(-1), { type: 'finished', conversationId: thread.id, turnId, status: 'failed', error: 'output_token_limit' })
  assert.deepEqual(reserves, [41_210_000])
  assert.equal(requests[1].max_output_tokens, 8192)

  const stored = await (await byPath(`/conversations/${thread.id}`)).json() as ConversationDetail
  assert.equal(stored.turns[0].output, partial)
  assert.equal(stored.turns[0].error, 'output_token_limit')

  const resume = (confirmed: boolean, continuedFrom = turnId) => client.call(turns, { method: 'POST', token,
    body: { turnId: randomUUID(), continuedFrom, locale: 'kk', cloudConsent: confirmed } })
  assert.equal((await resume(false)).status, 403)
  assert.equal((await resume(true, randomUUID())).status, 409)
  assert.equal(requests.length, 2)
  assert.equal((await saveProfile('deep')).status, 200)
  await budgetRefusal(await resume(true))
  assert.equal(requests.length, 2)
  const limits = await client.call('/settings', { method: 'PUT', token, body: { requestCents: 9, dayCents: 100, monthCents: 500 } })
  assert.equal(limits.status, 200)

  const continued = await resume(true)
  assert.match(await continued.text(), /"status":"completed"/)
  assert.equal(generations, 2)
  assert.equal(requests[3].max_output_tokens, 16_384)
  assert.deepEqual(requests[2].input, requests[3].input)
  assert.match(requests[3].instructions, /reason: output_token_limit/)
  assert.match(requests[3].instructions, /Do not repeat/)
  assert.equal(requests[3].input[0].content, firstBody.text)
  assert.ok(requests[3].input[1].content.endsWith(cutoff))
  assert.ok(requests[3].input[1].content.length < partial.length)
  assert.equal(requests[3].input.at(-1)?.content, 'Жауапты жалғастыру')
  const after = await (await byPath(`/conversations/${thread.id}`)).json() as ConversationDetail
  assert.equal(after.turns[1].continuedFrom, turnId)
  assert.equal(after.turns[1].output, ' әрі қарай жалғасады.')
  assert.equal(after.turns[0].status, 'failed')
  assert.equal((await resume(true)).status, 409)
  const { billing } = await (await byPath('/settings')).json() as Settings
  assert.equal(billing.pendingNanos, 0)
  assert.equal(billing.month.usage.output, 8292)
  assert.equal(billing.month.costNanos, 41_660_000)
})

test('a manually typed follow-up sees the saved partial answer and the network cause', async (t) => {
  const notices: string[] = []
  const inputs: { role: string; content: string }[][] = []
  const terminal = 'data: {"type":"response.output_text.delta","delta":"Полученный фрагмент."}\n\n'
  let generations = 0
  const cloud = localOpenAI(async (url, init) => {
    if (String(url).endsWith('/input_tokens')) return tokenCount()
    const body = JSON.parse(String(init?.body))
    notices.push(body.instructions)
    inputs.push(body.input)
    if (++generations === 1) return new Response(terminal, { headers: { 'Content-Type': 'text/event-stream' } })
    return completion(luna)
  })
  const client = await fixture(t, { cloud })
  const token = await client.signIn()
  const thread = await cloudConversation(client, token)
  const first = await client.send(token, thread.id, randomUUID(), 'Объясни подробно', true)
  assert.match(await first.text(), /"error":"provider_connection"/)
  const next = await client.send(token, thread.id, randomUUID(), 'Почему ты остановился?', true)
  assert.match(await next.text(), /"status":"completed"/)
  assert.match(notices[1], /reason: provider_connection/)
  assert.deepEqual(inputs[1], [
    { role: 'user', content: 'Объясни подробно' },
    { role: 'assistant', content: 'Полученный фрагмент.' },
    { role: 'user', content: 'Почему ты остановился?' },
  ])
  const { billing } = await (await client.call('/settings', { token })).json() as Settings
  assert.equal(generations, 2)
  assert.equal(billing.pendingNanos, 2_073_000)
})
