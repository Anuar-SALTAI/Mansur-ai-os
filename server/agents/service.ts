import { randomUUID } from 'node:crypto'
import { agentRoles, type AgentClaim, type AgentEvidence, type AgentModelDiagnostics, type AgentPhase, type AgentPlan,
  type AgentReport, type AgentRequest, type AgentReview, type AgentRole, type AgentTask, type AgentView, type TaskState } from '../../shared/agents.ts'
import { researchLink, type InternetProvider } from '../../shared/internet.ts'
import type { MemoryEntry } from '../../shared/persistent-memory.ts'
import { MOCK_MODEL, type ErrorCode, type Usage } from '../../shared/protocol.ts'
import { researchLanguage, reviewedResearchPlan } from '../../shared/research-plan.ts'
import { permits, type Principal } from '../access.ts'
import type { Settlement } from '../billing.ts'
import { systemClock } from '../clock.ts'
import { CoreError } from '../errors.ts'
import { braveChargeModel, braveTariffVersion } from '../internet/tariffs.ts'
import { collectEvidence, InternetTools, type ToolName, type ToolOutcome } from '../internet/tools.ts'
import type { Memory } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import { isProviderRequestId, ProviderError, type ModelRequest } from '../providers/model.ts'
import type { ModelRouter } from '../providers/router.ts'
import { currentTariff, maximumCost, MAX_CLOUD_INPUT_TOKENS, outputTokenLimit, usageCost } from '../tariffs.ts'
import { readAgentControl, readAgentRequest, taskId } from './request.ts'
import { agentChargeGroup } from './store.ts'
import { analysisText, roleInstructions, usableText, verifiedClaims } from './roles.ts'

import { phaseOutputTokens, readStage, stageFormat } from './schema.ts'

const limit = 24
const maxProviderText = 14_000
type Job = { owner: string; request: AgentRequest; generation: Record<AgentRole, number>; controller: AbortController;
  signal: AbortSignal; deadline: AbortSignal; provider?: InternetProvider; operations: number; finished: Promise<void> }
type Assignment<P extends AgentPhase = AgentPhase> = { role: AgentRole; phase: P; id: string }

async function abortable<T>(start: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  const { promise, reject } = Promise.withResolvers<never>()
  const cancel = () => reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([start(), promise]) }
  finally { signal.removeEventListener('abort', cancel) }
}

function failure(error: unknown): ErrorCode {
  return error instanceof CoreError || error instanceof ProviderError ? error.code : 'server_error'
}

export class MasterAgent {
  readonly #memory: Memory
  readonly #models: ModelRouter
  readonly #tools: InternetTools
  readonly #timeout: number
  #active?: Job

  constructor(memory: Memory, models: ModelRouter, tools?: InternetTools, timeout = 90_000) {
    this.#memory = memory
    this.#models = models
    this.#tools = tools ?? new InternetTools()
    this.#timeout = timeout
  }

  #principal(principal: Principal, manage = false) {
    if (!permits(principal, manage ? 'agents:manage' : 'agents:read')) throw new CoreError('forbidden')
    return principal.userId
  }

  view(principal: Principal): AgentView {
    const owner = this.#principal(principal)
    const store = this.#memory.agents
    const billing = this.#memory.billing.report(owner)
    return { halted: store.halted(owner), roles: store.roles(owner), models: this.#models.options(),
      ownerCost: { spent: billing.month.costNanos, held: billing.pendingNanos },
      active: store.active(owner), tasks: store.recent(owner) }
  }

  detail(principal: Principal, id: string): AgentTask {
    const owner = this.#principal(principal)
    if (!taskId(id)) throw new CoreError('invalid_request')
    const task = this.#memory.agents.detail(owner, id)
    if (!task) throw new CoreError('not_found')
    for (const ref of this.#memory.agents.memoryRefs(id)) {
      const record = this.#memory.persistent.get(owner, ref.id)
      if (!record || record.revision !== ref.revision) continue
      try {
        this.#memory.requireMemoryAccess(owner, task.conversation, [record], false)
        task.memories.push({ title: record.title, text: record.text.slice(0, 600) })
      } catch { /* A deleted, expired or revoked record disappears from the report. */ }
    }
    return task
  }

  start(principal: Principal, data: Record<string, unknown>) {
    const owner = this.#principal(principal, true)
    const request = readAgentRequest(data)
    const store = this.#memory.agents
    const existing = store.row(owner, request.id)
    if (existing) {
      if (existing.goal !== request.goal || existing.conversation !== request.conversation) throw new CoreError('conflict')
      return { id: existing.id, state: existing.state }
    }
    if (this.#active) throw new CoreError('busy')
    const conversation = this.#memory.find(owner, request.conversation)
    if (!conversation) throw new CoreError('not_found')
    assertNoMemorySecrets(request.goal)
    const cloud = Object.values(request.models).some((model) => model !== MOCK_MODEL)
    if (cloud) {
      if (!request.cloud || conversation.model === MOCK_MODEL) throw new CoreError('cloud_consent')
      this.#memory.requireCloudConsent(owner, request.conversation, true)
    }
    for (const model of Object.values(request.models)) {
      const route = this.#models.get(model)
      if (!route) throw new CoreError('model_not_allowed')
      if (!route.client) throw new CoreError('cloud_disabled')
    }
    if (request.budgetCents > this.#memory.billing.report(owner).limits.requestCents) throw new CoreError('budget_limit')
    if (request.memory) this.#memory.requireMemoryAccess(owner, request.conversation, [], false)
    const policy = this.#memory.internetPolicy(owner)
    if (request.publicQuery) {
      if (policy.mode === 'off') throw new CoreError('internet_off')
      this.#tools.validate({ kind: 'search', target: request.publicQuery, language: request.locale, confirmed: true })
    }
    const generation = Object.fromEntries(agentRoles.map((role) => [role, store.generation(owner, role)])) as Job['generation']
    if (!agentRoles.every((role) => store.allowed(owner, role, generation[role]))) {
      store.audit(owner, null, null, 'task', 'blocked')
      throw new CoreError('forbidden')
    }
    store.create(owner, request)
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(this.#timeout)
    const job: Job = { owner, request, generation, controller, deadline, signal: AbortSignal.any([controller.signal, deadline]),
      provider: request.publicQuery ? policy.provider : undefined, operations: 0, finished: Promise.resolve() }
    this.#active = job
    job.finished = Promise.resolve().then(() => this.#run(job)).finally(() => { this.#active = undefined })
    // The accepted request owns the work. Report database failures without logging task data.
    void job.finished.catch(() => { console.error('[mansur] agent_storage_error') })
    return { id: request.id, state: 'running' as const }
  }

  control(principal: Principal, input: Record<string, unknown>) {
    const owner = this.#principal(principal, true)
    const command = readAgentControl(input)
    const store = this.#memory.agents
    if (command.action === 'cancel') {
      if (!store.row(owner, command.id)) throw new CoreError('not_found')
      if (this.#active?.request.id === command.id) {
        store.audit(owner, command.id, null, 'owner', 'cancel')
        this.#active.controller.abort()
      }
    } else {
      store.change(owner, command)
      if (command.action !== 'resume' && this.#active?.owner === owner) this.#active.controller.abort()
    }
    return this.view(principal)
  }

  invalidate(owner: string, scope: 'cloud' | 'internet' | 'memory', conversation?: string) {
    const job = this.#active
    if (!job || job.owner !== owner || (conversation && conversation !== job.request.conversation)) return
    if ((scope === 'cloud' && job.request.cloud) || (scope === 'internet' && job.provider) ||
      (scope === 'memory' && job.request.memory)) job.controller.abort()
  }

  isUsing(owner: string, conversation: string) {
    return this.#active?.owner === owner && this.#active.request.conversation === conversation
  }

  async stop() {
    const active = this.#active
    active?.controller.abort()
    await active?.finished
  }

  #check(job: Job, role: AgentRole) {
    job.signal.throwIfAborted()
    const store = this.#memory.agents
    if (!store.allowed(job.owner, 'master', job.generation.master) || !store.allowed(job.owner, role, job.generation[role])) {
      store.audit(job.owner, job.request.id, role, 'permission', 'blocked')
      throw new CoreError('forbidden')
    }
    if (!this.#memory.find(job.owner, job.request.conversation)) throw new CoreError('not_found')
  }

  #cloud(job: Job, role: AgentRole) {
    this.#check(job, role)
    if (!job.request.cloud) throw new CoreError('cloud_consent')
    this.#memory.requireCloudConsent(job.owner, job.request.conversation, true)
  }

  #openOperation(job: Job, assignment: Assignment, kind: string) {
    if (++job.operations > limit) throw new CoreError('response_limit')
    const id = randomUUID()
    this.#memory.agents.operation(job.owner, job.request.id, assignment.id, assignment.role, id, kind, 'started')
    return id
  }

  async #model<P extends AgentPhase>(job: Job, assignment: Assignment<P>, data: object) {
    const { owner, request, signal } = job
    const { role, phase, id } = assignment
    const store = this.#memory.agents
    const route = this.#models.get(request.models[role])
    if (!route?.client) throw new CoreError('cloud_disabled')
    this.#check(job, role)
    const operation = this.#openOperation(job, assignment, 'model')
    const maxOutputTokens = phaseOutputTokens[phase]
    const diagnostics: AgentModelDiagnostics | undefined = route.provider === 'mock' ? undefined :
      { completion: 'not_dispatched', maxOutputTokens }
    let settlement: Settlement | undefined
    let status: 'done' | 'failed' | 'cancelled' | 'blocked' = 'failed'
    let accounting: Parameters<NonNullable<typeof route.client>['stream']>[1]
    let quote: { tariff: NonNullable<ReturnType<typeof currentTariff>>; count: number; output: number } | undefined
    let usage: Usage | undefined
    let iterator: AsyncIterator<string> | undefined
    const messages = [{ role: 'user' as const, content: JSON.stringify(data) }]
    const modelRequest: ModelRequest = { locale: request.locale, maxOutputTokens, signal, messages,
      ...(diagnostics && { structured: stageFormat(phase) }),
      instructions: roleInstructions(role, phase, request.locale) + '\n' + systemClock() }
    try {
      if (route.provider !== 'mock' && diagnostics) {
        this.#cloud(job, role)
        assertNoMemorySecrets(messages[0].content)
        const now = Date.now()
        const tariff = currentTariff(route.id, now)
        if (!tariff) throw new CoreError('price_unknown')
        const floor = maximumCost(tariff, 0, maxOutputTokens)
        this.#memory.billing.check(owner, floor, now, agentChargeGroup(request.id))
        const task = store.row(owner, request.id)
        if (!task) throw new CoreError('not_found')
        store.checkBudget(owner, task, role, 'model', floor)
        const count = await abortable(() => route.client!.countInput(modelRequest), signal)
        this.#cloud(job, role)
        if (!Number.isSafeInteger(count) || count < 1 || count > MAX_CLOUD_INPUT_TOKENS) throw new CoreError('invalid_request')
        diagnostics.countedInputTokens = count
        const output = outputTokenLimit(tariff, count, maxOutputTokens)
        diagnostics.maxOutputTokens = output
        if (output < 16) throw new CoreError('invalid_request')
        quote = { tariff, count, output }
        const charge = store.reserve(owner, request.id, id, role, operation, 'model',
          { model: route.id, tariffVersion: tariff.version, maxNanos: maximumCost(tariff, count, output), openedAt: Date.now() })
        settlement = 'unconfirmed'
        accounting = { clientRequestId: charge, onRequestId: (key) => {
          if (!signal.aborted && isProviderRequestId(key)) {
            diagnostics.requestId = key
            this.#memory.billing.noteRequest(charge, key)
          }
        }, onUsage: (value) => { usage = value },
        onCompletion: ({ state, reason }) => { diagnostics.completion = state; diagnostics.reason = reason } }
      }
      this.#check(job, role)
      if (diagnostics) diagnostics.completion = 'unknown'
      iterator = route.client.stream({ ...modelRequest, maxOutputTokens: quote?.output ?? maxOutputTokens }, accounting)[Symbol.asyncIterator]()
      let text = ''
      for (;;) {
        const step = await abortable(() => iterator!.next(), signal)
        if (step.done) break
        text += step.value
        if (text.length > maxProviderText) throw new CoreError('response_limit')
      }
      this.#check(job, role)
      if (diagnostics?.completion === 'unknown') diagnostics.completion = 'completed'
      const parsed = readStage(phase, text)
      status = 'done'
      return parsed
    } catch (error) {
      if (settlement && error instanceof ProviderError && error.rejected) settlement = 'released'
      if (signal.aborted) status = 'cancelled'
      if (diagnostics) {
        if (error instanceof ProviderError) diagnostics.requestId ??= error.requestId
        diagnostics.error = job.deadline.aborted ? 'timeout' : job.controller.signal.aborted ? undefined : failure(error)
        if (diagnostics.completion === 'unknown') {
          if (job.controller.signal.aborted) diagnostics.completion = 'cancelled'
          else if (error instanceof ProviderError && error.rejected) diagnostics.completion = 'failed'
        }
      }
      if (!signal.aborted && error instanceof CoreError && ['forbidden', 'budget_limit', 'cloud_consent', 'backup_finance', 'price_unknown'].includes(error.code)) status = 'blocked'
      throw error
    } finally {
      if (status !== 'done' && iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
      if (quote && usage) {
        const costNanos = usageCost(quote.tariff, usage, quote.count, quote.output)
        if (costNanos !== undefined) settlement = { costNanos, usage }
        if (diagnostics) {
          const safe = (value: number) => Number.isSafeInteger(value) && value >= 0 ? value : undefined
          diagnostics.inputTokens = safe(usage.input)
          diagnostics.outputTokens = safe(usage.output)
          diagnostics.reasoningTokens = safe(usage.reasoning)
        }
      }
      store.operation(owner, request.id, id, role, operation, 'model', status, settlement, diagnostics)
    }
  }

  async #assignment<P extends AgentPhase, T>(job: Job, role: AgentRole, phase: P, work: (assignment: Assignment<P>) => Promise<T>) {
    this.#check(job, role)
    const store = this.#memory.agents
    const { owner, request } = job
    const id = store.beginAssignment(owner, request.id, role, phase, request.models[role])
    try {
      const result = await work({ role, phase, id })
      this.#check(job, role)
      store.closeAssignment(owner, request.id, id, role, phase, 'completed', result)
      return result
    } catch (error) {
      store.closeAssignment(owner, request.id, id, role, phase, job.controller.signal.aborted ? 'cancelled' : 'failed',
        undefined, job.deadline.aborted ? 'timeout' : failure(error))
      throw error
    }
  }

  async #evidence(job: Job, assignment: Assignment, plan: AgentPlan) {
    const { owner, request, provider, signal } = job
    const { role, id } = assignment
    const store = this.#memory.agents
    const tools = this.#tools
    if (role !== 'researcher') throw new CoreError('forbidden')
    const web = plan.web && Boolean(provider && request.publicQuery)
    const evidence: AgentEvidence[] = []
    let memories: readonly MemoryEntry[] = []
    let gaps = false
    if (!web && !plan.memory) return { evidence, gaps: true, hasMemory: false }
    let operation: { id: string; rate?: number } | undefined
    const allowed = (tool: ToolName) => {
      this.#check(job, role)
      if (tool === 'memory.search') {
        if (!request.memory || !plan.memory) return false
        this.#memory.requireMemoryAccess(owner, request.conversation, [], false)
        return true
      }
      const policy = this.#memory.internetPolicy(owner)
      return web && policy.mode !== 'off' && provider === policy.provider
    }
    const router = tools.router((text) => {
      this.#memory.requireMemoryAccess(owner, request.conversation, [], false)
      return this.#memory.persistent.relevant(owner, text, false).slice(0, 3)
    }, () => {
      if (!allowed('web.search') || !operation || !provider) throw new CoreError('internet_consent')
      const rate = tools.rate(provider)
      if (!rate) return
      store.reserve(owner, request.id, id, role, operation.id, 'web.search',
        { model: braveChargeModel, tariffVersion: braveTariffVersion, maxNanos: rate, openedAt: Date.now() })
      operation.rate = rate
    })
    const authority = { grants: new Set<ToolName>([...(web ? ['web.search', 'web.fetch'] as const : []),
      ...(plan.memory && request.memory ? ['memory.search'] as const : [])]), allowed,
    record: (tool: ToolName, outcome: ToolOutcome) => {
      if (outcome === 'started') {
        operation = { id: this.#openOperation(job, assignment, tool) }
        return
      }
      const key = operation?.id ?? randomUUID()
      const settlement = operation?.rate === undefined ? undefined : outcome === 'done' ? { costNanos: operation.rate } : 'unconfirmed'
      store.operation(owner, request.id, id, role, key, tool, outcome, settlement)
      operation = undefined
    } }
    if (plan.memory && request.memory) {
      memories = await router.run('memory.search', { text: request.goal }, authority, signal)
      this.#memory.requireMemoryAccess(owner, request.conversation, memories, false)
      store.recordMemories(request.id, id, memories)
    }
    if (web && provider && request.publicQuery) {
      const query = request.publicQuery
      const language = researchLanguage(query, request.locale)
      const result = await collectEvidence({ kind: 'search', target: query, language, confirmed: true }, provider,
        router, authority, signal, () => {}, reviewedResearchPlan(query, language, query))
      gaps = result.gaps
      for (const { source, text } of result.evidence) {
        const url = researchLink(source.url)
        if (!url) continue
        try { assertNoMemorySecrets(decodeURIComponent(url.href)) } catch { continue }
        const excerpt = source.read ? usableText(text, 1600) : ''
        evidence.push({ id: evidence.length + 1, source: { ...source, url: url.href,
          title: usableText(source.title, 180) || url.hostname, read: Boolean(excerpt) }, text: excerpt })
      }
      store.recordEvidence(request.id, id, evidence)
    }
    return { evidence, gaps: gaps || !evidence.some(({ source }) => source.read), hasMemory: memories.length > 0 }
  }

  async #review(job: Job, candidates: { accepted: AgentClaim[]; rejected: number }, evidence: AgentEvidence[], gaps: boolean) {
    return this.#assignment(job, 'reviewer', 'review', async (assignment): Promise<AgentReview> => {
      const answer = await this.#model(job, assignment, { goal: job.request.goal, evidence, claims: candidates.accepted, gaps })
      const accepted = candidates.accepted.filter((_, index) => !answer.reject.includes(index))
      return { accepted, rejected: candidates.rejected + candidates.accepted.length - accepted.length,
        concerns: usableText(answer.concerns, 600), disputed: answer.disputed === true,
        insufficient: gaps || !accepted.length || answer.insufficient === true }
    })
  }

  async #run(job: Job) {
    const { request, owner } = job
    const store = this.#memory.agents
    const kk = request.locale === 'kk'
    let state: TaskState = 'completed'
    let error: ErrorCode | undefined
    try {
      const plan = await this.#assignment(job, 'master', 'plan', async (assignment): Promise<AgentPlan> => {
        const web = Boolean(job.provider)
        const data = await this.#model(job, assignment, { goal: request.goal, web, memory: request.memory })
        return { summary: usableText(data.summary, 500), web: web && data.web, memory: request.memory && data.memory,
          needsOwner: data.needsOwner === true, newRole: usableText(data.newRole, 300) || undefined }
      })
      if (plan.needsOwner) {
        await this.#assignment(job, 'master', 'report', async (): Promise<AgentReport> => ({
          summary: kk ? 'Жалғастыру үшін иесінің шешімі қажет.' : 'Для продолжения нужно решение владельца.',
          claims: [], insufficient: true, needsOwner: true, newRole: plan.newRole,
        }))
        return
      }
      let evidence: AgentEvidence[] = []
      let gaps = true
      let hasMemory = false
      const candidates = await this.#assignment(job, 'researcher', 'research', async (assignment) => {
        ({ evidence, gaps, hasMemory } = await this.#evidence(job, assignment, plan))
        const data = await this.#model(job, assignment, { goal: request.goal, evidence, gaps })
        return verifiedClaims(data.claims, evidence)
      })
      let review = await this.#review(job, candidates, evidence, gaps)
      if ((review.rejected || review.disputed || review.insufficient) && evidence.some(({ source }) => source.read)) {
        const refined = await this.#assignment(job, 'researcher', 'refine', async (assignment) => {
          const data = await this.#model(job, assignment, { goal: request.goal, evidence, review, gaps })
          return verifiedClaims(data.claims, evidence)
        })
        review = await this.#review(job, { ...refined, rejected: refined.rejected + review.rejected }, evidence, gaps)
      }
      await this.#assignment(job, 'master', 'report', async (assignment): Promise<AgentReport> => {
        const model = await this.#model(job, assignment, { goal: request.goal,
          claims: review.accepted.map(({ id, quote }, index) => ({ ref: index + 1, id, quote })),
          sources: evidence.filter(({ id }) => review.accepted.some((claim) => claim.id === id))
            .map(({ id, source: { title, official, publishedAt, retrievedAt } }) => ({ id, title, official, publishedAt, retrievedAt })),
          gaps: review.insufficient, disputed: review.disputed, review: review.concerns })
        const { order } = model
        const rank = (claim: AgentClaim) => order.includes(claim.id) ? order.indexOf(claim.id) : order.length
        const claims = [...review.accepted].sort((a, b) => rank(a) - rank(b))
        const summary = claims.length
          ? kk ? 'Дереккөздерден тексерілген үзінділер және рецензия.' : 'Сверенные выдержки из источников и рецензия.'
          : hasMemory
            ? kk ? 'Жергілікті жадтан ұқсас жазбалар табылды. Сыртқы деректер жеткіліксіз.' : 'Найдены связанные записи локальной памяти. Внешних свидетельств недостаточно.'
            : kk ? 'Қорытынды жасауға тексерілетін дерек жеткіліксіз.' : 'Проверяемых сведений для вывода недостаточно.'
        const findings = model.findings.flatMap(({ heading, detail, refs }) => {
          if (!refs.length || refs.some((ref) => !review.accepted[ref - 1])) return []
          const title = analysisText(heading, 100)
          const reasoning = analysisText(detail, 320)
          return title && reasoning ? [{ heading: title, detail: reasoning,
            refs: [...new Set(refs.map((ref) => review.accepted[ref - 1].id))] }] : []
        })
        const risks = model.risks.map((risk) => analysisText(risk, 200)).filter(Boolean)
        const steps = model.steps.map((step) => analysisText(step, 200)).filter(Boolean)
        return { summary, claims, findings, risks, steps,
          insufficient: review.insufficient || (request.models.master !== MOCK_MODEL && !findings.length),
          needsOwner: model.needsOwner || review.disputed,
          recommendation: analysisText(model.recommendation, 450) || undefined, newRole: plan.newRole }
      })
    } catch (problem) {
      state = job.controller.signal.aborted ? 'cancelled' : 'failed'
      error = job.deadline.aborted ? 'timeout' : state === 'cancelled' ? undefined : failure(problem)
    } finally { store.end(owner, request.id, state, error) }
  }
}
