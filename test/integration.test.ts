import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { test, type TestContext } from 'node:test'
import { API, type Conversation, type ConversationDetail, type ConversationPage, type TurnEvent } from '../shared/protocol.ts'
import { MansurCore } from '../server/core.ts'
import { HOST, integrationApi } from '../server/http.ts'
import { Memory } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import type { ModelProvider } from '../server/providers/model.ts'

const passphrase = 'synthetic local passphrase'
const message = 'Проверка истории'
const fake = { async *stream() { yield 'Часть 1. '; yield 'Часть 2.' } } satisfies ModelProvider

async function fixture(t: TestContext, {
  path = ':memory:', provider = fake, timeout = 2000,
}: { path?: string; provider?: ModelProvider; timeout?: number } = {}) {
  const memory = new Memory(path)
  memory.recoverInterrupted()
  const audit: string[] = []
  const core = new MansurCore(memory, provider, 'mock', timeout)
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

  const send = (token: string, id: string, turnId: string, text = message) =>
    call(`/conversations/${id}/turns`, { method: 'POST', token, body: { turnId, text, locale: 'ru' } })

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
  assert.match(valid.headers.get('permissions-policy') ?? '', /camera=\(\), microphone=\(\)/)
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
