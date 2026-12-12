import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentPhase } from '../shared/agents.ts'
import { phaseOutputTokens, stageFormat } from '../server/agents/schema.ts'
import { MasterAgent } from '../server/agents/service.ts'
import { InternetTools } from '../server/internet/tools.ts'
import { PublicWebTransport } from '../server/internet/transport.ts'
import { initializeSchema } from '../server/memory.ts'
import { MockProvider } from '../server/providers/mock.ts'
import { OpenAIProvider } from '../server/providers/openai.ts'
import { ModelRouter } from '../server/providers/router.ts'
import { TestMemory, tempDirectory } from './fixtures/resources.ts'

const owner = { userId: 'local-owner', channel: 'local-web', deviceId: 'loopback' } as const
const luna = 'gpt-6-luna'
const terra = 'gpt-6.1-terra'
const sourceQuery = 'мемлекеттік сатып алу құжаттары'
const goal = 'Қазақстанда мемлекеттік сатып алуға қатысу үшін кәсіпкер қандай дайындықтан өтуі керек? Қажетті құжаттарды, негізгі талаптарды және ықтимал тәуекелдерді анықтап, іс-қимыл жоспарын дайында'
const quote = 'Сынақ нұсқаулығы өтінімге тіркеу хатын қосуды ұсынады.'
const other = 'Сынақта ұсыныстардың мерзімі мен құжаттардың нұсқасы бөлек тексеріледі.'
const privateOutput = 'PRIVATE_OUTPUT_CANARY'
const phases: AgentPhase[] = ['plan', 'research', 'review', 'refine', 'review', 'report']

function webFixture(braveSearch?: () => void) {
  return new InternetTools(new PublicWebTransport(async () => [{ address: '93.184.215.14', family: 4 }], async (url) => {
    if (url.hostname === 'api.search.brave.com') braveSearch?.()
    const search = url.pathname.includes('/search')
    const title = 'Мемлекеттік сатып алу құжаттары · синтетикалық дерек'
    const content = search ? JSON.stringify({ pages: [{ key: 'procurement-fixture', title }] }) :
      '<title>' + title + '</title><main>Мемлекеттік сатып алу құжаттары туралы сынақ. ' + quote + ' ' + other + '</main>'
    return { status: 200, headers: { 'content-type': search ? 'application/json' : 'text/html' },
      body: (async function* () { yield Buffer.from(content) })(), close() {} }
  }), braveSearch && { token: 'synthetic-brave-transport-fixture', rateNanos: 5_000_000 })
}

function validReply(phase: AgentPhase, number: number) {
  switch (phase) {
    case 'plan':
      return { summary: 'Дайындық құжаттарын анықтап, сынақ деректерін салыстыру.', web: true,
        memory: false, needsOwner: false, newRole: null }
    case 'research': return { claims: [{ id: 1, quote: other }, { id: 1, quote }] }
    case 'refine': return { claims: [{ id: 1, quote }] }
    case 'review': return { reject: number === 3 ? [0] : [], concerns: 'Дәйексөздердің қолданылу аясын тексеру.',
      disputed: false, insufficient: false, followup: null, calculation: null }
    case 'report': return { order: [1], findings: [
      { heading: 'Құжаттарды жинау', detail: 'Сынақтағы тіркеу хатын өтінім құжаттарының тізіміне енгізуге болады.', refs: [1] },
      { heading: 'Ойдан шығарылған талап', detail: 'Бұл қорытындыға жарамды сілтеме берілмеген.', refs: [1, 99] },
    ], steps: ['Өтінім құжаттарының тізімін жасаңыз.', 'Өтінімді тапсырар алдында құжаттарды салыстырыңыз.'],
    risks: ['Мерзім мен құжат нұсқасын тексеру қажет.'], needsOwner: false, recommendation: null }
  }
}

type Generation = { phase: AgentPhase; cap: number; requestId: string; body: Record<string, unknown> }
type Override = { status?: 'completed' | 'incomplete'; reason?: string; text?: string; refusal?: boolean; omitUsage?: boolean; disconnect?: boolean }

function fixture(db: TestMemory, model: string, select?: (call: Generation) => Override | undefined,
  setup: { reportUsage?: number; rejectSchema?: boolean; braveSearch?: () => void } = {}) {
  const calls: Generation[] = []
  const counts = new Map<AgentPhase, string>()
  let transportCalls = 0
  const transport: typeof fetch = async (url, options) => {
    transportCalls++
    assert.equal(options?.redirect, 'error')
    const endpoint = new URL(String(url))
    assert.equal(endpoint.origin, 'https://api.openai.com')
    const body = JSON.parse(String(options?.body)) as { instructions: string; model: string; text: { format: object };
      stream?: boolean; max_output_tokens?: number; store?: boolean }
    assert.equal(body.model, model)
    const phase = body.instructions.match(/^MANSUR_AGENT_STAGE=(\w+)/u)?.[1] as AgentPhase
    const schema = stageFormat(phase)
    assert.deepEqual(body.text.format, { type: 'json_schema', ...schema, strict: true })
    if (endpoint.pathname === '/v1/responses/input_tokens') {
      counts.set(phase, JSON.stringify(body.text))
      if (setup.rejectSchema) return Response.json({ error: { code: 'invalid_json_schema', message: privateOutput } },
        { status: 400, headers: { 'x-request-id': 'req_fixture_schema' } })
      return Response.json({ object: 'response.input_tokens', input_tokens: 140 })
    }
    assert.equal(endpoint.pathname, '/v1/responses')
    assert.equal(JSON.stringify(body.text), counts.get(phase))
    assert.equal(body.stream, false)
    assert.equal(body.store, false)
    assert.ok(new Headers(options?.headers).get('X-Client-Request-Id'))
    assert.equal(body.max_output_tokens, phaseOutputTokens[phase])
    const call = { phase, cap: body.max_output_tokens, requestId: 'req_fixture_' + (calls.length + 1), body }
    calls.push(call)
    const change = select?.(call)
    if (change?.disconnect) throw new TypeError(privateOutput)
    const text = change?.text ?? JSON.stringify(validReply(phase, calls.length))
    const output = phase === 'report' ? setup.reportUsage ?? 150 : 70
    const status = change?.status ?? 'completed'
    return Response.json({
      id: 'resp_fixture', object: 'response', model, service_tier: 'default', status,
      incomplete_details: status === 'incomplete' ? { reason: change?.reason } : null,
      output: [{ type: 'message', role: 'assistant', content: [change?.refusal
        ? { type: 'refusal', refusal: privateOutput } : { type: 'output_text', text }] }],
      ...(!change?.omitUsage && { usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 0 },
        output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 120 + output } }),
    }, { headers: { 'x-request-id': call.requestId } })
  }
  const service = new MasterAgent(db, new ModelRouter(new MockProvider(),
    [{ id: model, provider: 'openai', client: new OpenAIProvider('synthetic-agent-provider-fixture', model, transport) }]), webFixture(setup.braveSearch), 5_000)
  const conversation = db.create(owner.userId, model).id
  db.setInternetPolicy(owner.userId, 'confirm', setup.braveSearch ? 'brave' : 'wikimedia')
  const task = { id: randomUUID(), conversation, goal, locale: 'kk', publicQuery: sourceQuery, memory: false,
    cloud: true, models: { master: model, researcher: model, reviewer: model }, budgetCents: 5 }
  return { service, task, calls, counts, transportCalls: () => transportCalls }
}

async function outcome(service: MasterAgent, id: string) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const result = service.detail(owner, id)
    if (result.state !== 'running') return result
    await delay(10)
  }
  assert.fail('Agent fixture did not reach its terminal state')
}

for (const model of [luna, terra]) {
  test(model + ' structured stages execute through the OpenAI SDK and build a grounded Kazakh action plan', async () => {
    using db = new TestMemory(':memory:')
    const { service, task, calls } = fixture(db, model, (call) => call.phase === 'plan'
      ? { text: '```json\n' + JSON.stringify(validReply(call.phase, 1)) + '\n```' } : undefined, { reportUsage: 1120 })
    service.start(owner, task)
    const result = await outcome(service, task.id)
    assert.equal(result.state, 'completed', JSON.stringify(result))
    assert.deepEqual(calls.map(({ phase }) => phase), phases)
    assert.deepEqual(result.report?.findings?.map(({ heading, refs }) => [heading, refs]), [['Құжаттарды жинау', [1]]])
    assert.match(result.report?.findings?.[0].detail ?? '', /тіркеу хатын/u)
    assert.equal(result.report?.steps?.length, 2)
    assert.equal(result.report?.risks?.length, 1)
    assert.equal(result.report?.claims[0].quote, quote)
    assert.deepEqual(result.operations.at(-1)?.diagnostics, { completion: 'completed', maxOutputTokens: 2048,
      countedInputTokens: 140, requestId: 'req_fixture_6', inputTokens: 120, outputTokens: 1120, reasoningTokens: 0 })
    assert.ok(result.cost.spent > 0)
    assert.equal(result.cost.held, 0)
  })
}

for (const phase of ['plan', 'research', 'review', 'refine', 'report'] as const) {
  test('cloud ' + phase + ' classifies invalid JSON, invalid schema and incomplete answers without retry', async (t) => {
    for (const [code, reply, completion] of [
      ['provider_json_invalid', { text: '{"fragment": "' + privateOutput }, 'completed'],
      ['provider_schema_invalid', { text: JSON.stringify({ ...validReply(phase, 1), extraneous: privateOutput }) }, 'completed'],
      ['provider_incomplete', { status: 'incomplete', reason: privateOutput, text: '{"fragment":' }, 'incomplete'],
    ] as const) await t.test(code, async () => {
      using db = new TestMemory(':memory:')
      const { service, task, calls } = fixture(db, luna, (call) => call.phase === phase ? reply : undefined)
      service.start(owner, task)
      const result = await outcome(service, task.id)
      assert.equal(result.error, code)
      assert.equal(result.assignments.at(-1)?.phase, phase)
      const diagnostics = result.operations.at(-1)?.diagnostics
      assert.equal(diagnostics?.completion, completion)
      assert.equal(diagnostics?.reason, completion === 'incomplete' ? 'other' : undefined)
      assert.equal(diagnostics?.error, code)
      assert.equal(diagnostics?.requestId, calls.at(-1)?.requestId)
      assert.equal(diagnostics?.outputTokens, phase === 'report' ? 150 : 70)
      assert.equal(result.cost.held, 0)
      assert.ok(result.cost.spent > 0)
      assert.equal(JSON.stringify(result).includes(privateOutput), false)
      const total = calls.length
      assert.deepEqual(service.start(owner, task), { id: task.id, state: 'failed' })
      assert.equal(calls.length, total)
    })
  })
}

test('empty, refused and token-limited agent responses remain distinguishable and never consume a partial JSON result', async (t) => {
  for (const [code, reply, completion] of [
    ['provider_empty', { text: ' \n ' }, 'completed'],
    ['provider_refused', { refusal: true }, 'refused'],
    ['output_token_limit', { status: 'incomplete', reason: 'max_output_tokens', text: JSON.stringify(validReply('plan', 1)) }, 'incomplete'],
  ] as const) await t.test(code, async () => {
    using db = new TestMemory(':memory:')
    const { service, task, calls } = fixture(db, luna, () => reply)
    service.start(owner, task)
    const result = await outcome(service, task.id)
    assert.equal(result.error, code)
    assert.equal(result.plan, undefined)
    assert.equal(result.operations[0].diagnostics?.completion, completion)
    assert.equal(result.operations[0].diagnostics?.reason, code === 'output_token_limit' ? 'max_output_tokens' : undefined)
    assert.equal(JSON.stringify(result).includes(privateOutput), false)
    assert.equal(calls.length, 1)
    assert.equal(result.cost.held, 0)
  })
})

test('a rejected schema preserves only the token-count request ID and never starts generation', async () => {
  using db = new TestMemory(':memory:')
  const { service, task, calls, transportCalls } = fixture(db, luna, undefined, { rejectSchema: true })
  service.start(owner, task)
  const result = await outcome(service, task.id)
  assert.equal(result.error, 'provider_schema_rejected')
  assert.deepEqual(result.operations[0].diagnostics, { completion: 'not_dispatched', maxOutputTokens: 768,
    requestId: 'req_fixture_schema', error: 'provider_schema_rejected' })
  assert.equal(calls.length, 0)
  assert.equal(transportCalls(), 1)
  assert.deepEqual(result.cost, { spent: 0, held: 0 })
  assert.equal(JSON.stringify(result).includes(privateOutput), false)
})

test('uncertain provider outcome keeps a single reserve and idempotent task restart never replays it', async () => {
  using db = new TestMemory(':memory:')
  const { service, task, calls } = fixture(db, luna, () => ({ disconnect: true }))
  service.start(owner, task)
  const result = await outcome(service, task.id)
  assert.equal(result.error, 'provider_connection')
  assert.equal(result.operations[0].diagnostics?.completion, 'unknown')
  assert.ok(result.cost.held > 0)
  assert.equal(result.cost.spent, 0)
  service.start(owner, task)
  assert.equal(calls.length, 1)
})

test('larger report token cap still respects the task and owner financial limits', async () => {
  using db = new TestMemory(':memory:')
  const { service, task, calls, counts } = fixture(db, terra)
  db.billing.setLimits(owner.userId, { requestCents: 1, dayCents: 10, monthCents: 20 })
  service.start(owner, { ...task, budgetCents: 1 })
  const result = await outcome(service, task.id)
  assert.equal(result.error, 'budget_limit')
  assert.equal(result.assignments.at(-1)?.phase, 'report')
  assert.deepEqual(calls.map(({ phase }) => phase), phases.slice(0, -1))
  assert.equal(counts.has('report'), false)
  assert.equal(result.operations.at(-1)?.diagnostics?.completion, 'not_dispatched')
  assert.equal(result.cost.held, 0)
  assert.equal(db.billing.report(owner.userId).limits.requestCents, 1)
})

test('adding diagnostics preserves pre-fix assignments and operation status in a schema 11 profile', () => {
  using directory = tempDirectory('mansur-agent-diagnostics-')
  const path = join(directory.path, 'archive.sqlite')
  const task = randomUUID()
  {
    using legacy = new DatabaseSync(path)
    initializeSchema(legacy, 0, 11)
    legacy.prepare(`INSERT INTO agent_tasks (id, owner_id, conversation_id, goal, state, budget_cents, created_at, role_budgets)
      VALUES (?, ?, ?, ?, 'failed', 5, 1, '{}')`).run(task, owner.userId, randomUUID(), goal)
    legacy.prepare("INSERT INTO agent_assignments VALUES ('legacy-role', ?, 'master', 'plan', '0.6.0', ?, 'failed', 'provider_incomplete', NULL)")
      .run(task, luna)
    legacy.exec("INSERT INTO agent_operations VALUES ('legacy-call', 'legacy-role', 'model', 'failed')")
  }
  using database = new TestMemory(path)
  const saved = database.agents.detail(owner.userId, task)
  assert.equal(saved?.assignments[0].error, 'provider_incomplete')
  assert.equal(saved?.operations[0].state, 'failed')
  assert.equal(saved?.operations[0].diagnostics, undefined)
})

test('completed response without usage blocks the next paid stage within the same task',async()=>{
  using db=new TestMemory(':memory:')
  const {service,task,calls,counts}=fixture(db,luna,()=>({omitUsage:true}))
  service.start(owner,task)
  const result=await outcome(service,task.id)
  assert.equal(result.error,'budget_limit')
  assert.equal(calls.length,1)
  assert.equal(counts.size,1)
  assert.ok(result.cost.held>0)
  assert.equal(result.cost.spent,0)
})

test('unknown model usage also blocks paid web search before transport dispatch',async()=>{
  using db=new TestMemory(':memory:')
  let searches=0
  const {service,task,calls}=fixture(db,luna,()=>({omitUsage:true}),{braveSearch:()=>{searches++}})
  service.start(owner,task)
  const result=await outcome(service,task.id)
  assert.equal(result.error,'budget_limit')
  assert.ok(result.operations.some(({kind})=>kind==='web.search'))
  assert.equal(searches,0)
  assert.equal(calls.length,1)
  assert.ok(result.cost.held>0)
})
