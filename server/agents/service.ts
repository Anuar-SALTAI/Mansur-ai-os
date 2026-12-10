import { workflowGuidance } from '../accountability/service.ts'
import type { AgentAcademy } from '../academy/service.ts'
import type { AgentFactory } from '../factory/service.ts'
import { abortable } from '../providers/abortable.ts'
import { randomUUID } from 'node:crypto'
import { agentRoles, type AgentClaim, type AgentEvidence, type AgentModelDiagnostics, type AgentPhase, type AgentPlan, type AgentPreferences,
  type AgentReport, type AgentRequest, type AgentReview, type AgentRole, type AgentTask, type AgentView, type TaskState } from '../../shared/agents.ts'
import { researchLink, searchLanguages, type InternetProvider } from '../../shared/internet.ts'
import { documentMimes,docxMime,isMetadataCard,type ReadFailure } from '../../shared/knowledge.ts'
import type { MemoryEntry } from '../../shared/persistent-memory.ts'
import { coordinationIntent } from '../../shared/coordination.ts'
import { MOCK_MODEL, type ErrorCode, type Usage } from '../../shared/protocol.ts'
import { followupFocus, followupPublicPlan, publicResearchPlan, researchLanguage, reviewedResearchPlan, type PublicSearchPlan } from '../../shared/research-plan.ts'
import { channelAllows, permits, type Principal } from '../access.ts'
import type { Settlement } from '../billing.ts'
import { systemClock } from '../clock.ts'
import { CoreError, DocumentError } from '../errors.ts'
import { braveChargeModel, braveTariffVersion } from '../internet/tariffs.ts'
import { collectEvidence, InternetTools, type ToolName, type ToolOutcome } from '../internet/tools.ts'
import { publicTarget } from '../internet/transport.ts'
import { isOfficial,type Evidence } from '../internet/sources.ts'
import { compareEdition,matchesIdentity } from '../knowledge/fallback.ts'
import { ProfessionalLearning } from '../knowledge/learning-service.ts'
import type { Memory } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import { isProviderRequestId, ProviderError, type ModelRequest } from '../providers/model.ts'
import type { ModelRouter } from '../providers/router.ts'
import { currentTariff, maximumCost, MAX_CLOUD_INPUT_TOKENS, NANOS_PER_CENT, outputTokenLimit, usageCost } from '../tariffs.ts'
import { readAgentControl, readAgentPreferences, readAgentRequest, taskId } from './request.ts'
import { agentChargeGroup } from './store.ts'
import { analysisText, checkArithmetic, reportText, roleInstructions, usableText, verifiedClaims } from './roles.ts'

import { phaseOutputTokens, readStage, stageFormat } from './schema.ts'

const limit = 24
const luna = 'gpt-6-luna'
const terra = 'gpt-6.1-terra'
const maxProviderText = 14_000
type Job = { owner: string; request: AgentRequest; generation: Record<AgentRole, number>; controller: AbortController;
  signal: AbortSignal; deadline: AbortSignal; group: string; provider?: InternetProvider; operations: number; finished: Promise<void>;
  schedule?: ScheduledAuthority; principal: Principal }
export type ScheduledAuthority = { sources: readonly string[]; check(): void; budget(amount: number, stage: 'text' | 'search'): void }
type Assignment<P extends AgentPhase = AgentPhase> = { role: AgentRole; phase: P; id: string }

function failure(error: unknown): ErrorCode {
  return error instanceof CoreError || error instanceof ProviderError ? error.code : 'server_error'
}

type ChatTask = Pick<AgentRequest, 'id' | 'conversation' | 'locale' | 'goal'> & { voiceSession?: string; cloudConsent?: boolean }

export class MasterAgent {
  readonly #memory: Memory
  readonly #models: ModelRouter
  readonly #tools: InternetTools
  readonly #timeout: number
  readonly #factory?: AgentFactory
  readonly #academy?: AgentAcademy
  readonly #learning: ProfessionalLearning
  #active?: Job
  #import?: AbortController

  constructor(memory: Memory, models: ModelRouter, tools?: InternetTools, timeout = 90_000, factory?: AgentFactory, academy?: AgentAcademy) {
    this.#memory = memory
    this.#models = models
    this.#tools = tools ?? new InternetTools()
    this.#timeout = timeout
    this.#factory = factory
    this.#academy = academy
    this.#learning = new ProfessionalLearning(memory,models)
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

  preferences(principal: Principal) {
    return this.#memory.agents.preferences(this.#principal(principal))
  }

  savePreferences(principal: Principal, values: Record<string, unknown>) {
    if (principal.channel !== 'local-web') throw new CoreError('forbidden')
    const owner = this.#principal(principal, true)
    const settings = readAgentPreferences(values)
    if (Object.values(settings.models).some((id) => !this.#models.get(id))) throw new CoreError('model_not_allowed')
    if (settings.budgetCents > this.#memory.billing.report(owner).limits.requestCents) throw new CoreError('budget_limit')
    if (this.#active?.owner === owner) this.#active.controller.abort()
    this.#academy?.halt(owner)
    return this.#memory.agents.setPreferences(owner, settings)
  }

  #modelsFor(owner: string, settings: AgentPreferences, goal: string, group?: string) {
    const models = { ...settings.models }
    const rate = currentTariff(terra, Date.now())
    if (settings.strategy === 'adaptive' && settings.allowTerra && models.master === luna &&
      coordinationIntent(goal) === 'agents' && rate && this.#models.get(terra)?.client) {
      // Reserve room for one heavier synthesis plus the bounded Luna stages.
      // The exact token count is still checked atomically before each call.
      const other = currentTariff(luna, Date.now())
      const allowance = this.#memory.billing.allowances(owner, Date.now(), group)
      const estimated = maximumCost(rate, 4000, phaseOutputTokens.plan + phaseOutputTokens.report) +
        (other ? maximumCost(other, 8000, phaseOutputTokens.plan + 2 * (phaseOutputTokens.research + phaseOutputTokens.review)) : Infinity)
      if (estimated <= Math.min(settings.budgetCents * NANOS_PER_CENT, allowance.request, allowance.day, allowance.month)) models.master = terra
    }
    return models
  }

  #fromChat(owner: string, input: ChatTask, settings: AgentPreferences, cloud: boolean, web: boolean) {
    const plan = web && this.#memory.internetPolicy(owner).mode !== 'off' ?
      publicResearchPlan(input.goal, researchLanguage(input.goal, input.locale)) : undefined
    return { ...input, models: settings.models, adaptive: settings.strategy === 'adaptive' ? true : undefined, budgetCents: settings.budgetCents, memory: false, cloud, publicQuery: plan?.queries[0]?.target }
  }

  routeDialogue(principal: Principal, input: ChatTask) {
    const owner = this.#principal(principal, true)
    const prefs = this.#memory.agents.preferences(owner)
    if (prefs.mode === 'manual' || input.goal.length > 3000 || this.#memory.agents.halted(owner)) return
    const intent = coordinationIntent(input.goal)
    if (intent !== 'agents' && intent !== 'analysis') return
    if (prefs.mode === 'auto' && intent === 'agents') {
      const automatic = this.#fromChat(owner, input, prefs, prefs.autoCloud,
        prefs.autoWeb && channelAllows(principal, 'internet') && this.#memory.internetPolicy(owner).mode === 'auto')
      try {
        if (Object.values(automatic.models).some((model) => model !== MOCK_MODEL)) {
          if (!prefs.autoCloud) throw new CoreError('cloud_consent')
          this.#memory.requireCloudConsent(owner, input.conversation, input.cloudConsent === true)
        }
        if (prefs.autoWeb && this.#memory.internetPolicy(owner).mode === 'confirm' &&
          publicResearchPlan(input.goal, researchLanguage(input.goal, input.locale))) throw new CoreError('internet_consent')
        this.start(principal, automatic, input.voiceSession)
        return { agentTaskId: input.id }
      } catch (error) {
        if (!(error instanceof CoreError) || !['cloud_consent', 'cloud_disabled', 'budget_limit', 'forbidden', 'internet_off', 'internet_consent', 'memory_secret', 'busy'].includes(error.code)) throw error
      }
    }
    this.#memory.proposeAgentTurn(owner, input.conversation, input.id, input.goal, input.locale, input.voiceSession)
    return { agentProposal: true as const }
  }

  acceptProposal(principal: Principal, values: Record<string, unknown>) {
    const owner = this.#principal(principal, true)
    const { id, conversation, locale, cloud, web } = values
    if (!taskId(id) || !taskId(conversation) || (locale !== 'kk' && locale !== 'ru') || typeof cloud !== 'boolean' ||
      typeof web !== 'boolean' || !this.#memory.find(owner, conversation)) throw new CoreError('invalid_request')
    const turn = this.#memory.getTurn(conversation, id)
    if (!turn?.agentProposal && !turn?.agentTaskId) throw new CoreError('not_found')
    const preferences = this.#memory.agents.preferences(owner)
    return this.start(principal, this.#fromChat(owner, { id, conversation, locale, goal: turn.input }, preferences, cloud, web))
  }

  detail(principal: Principal, id: string): AgentTask {
    const owner = this.#principal(principal)
    if (!taskId(id)) throw new CoreError('invalid_request')
    const task = this.#memory.agents.detail(owner, id)
    if (!task) throw new CoreError('not_found')
    const documents = this.#memory.knowledge.list(owner,id)
    const failures = this.#memory.knowledge.failures(owner,id)
    if (documents.length || failures.length || task.plan?.web) {
      const supported = task.state === 'completed' && task.report && !task.report.insufficient && task.report.claims.length > 0 &&
        !task.report.needsOwner && !task.review?.disputed && task.assignments.some(({role,model})=>role==='reviewer' && model!==MOCK_MODEL)
      task.research = { outcome:task.state==='running' ? 'pending' : supported ? 'supported' : 'insufficient', documents, failures }
    }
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

  #knowledgeOwner(principal: Principal) {
    if (principal.channel !== 'local-web') throw new CoreError('forbidden')
    return this.#principal(principal,true)
  }

  documents(principal: Principal) { return this.#memory.knowledge.list(this.#knowledgeOwner(principal)) }

  document(principal: Principal, id: string, query: string, offset: number) {
    if (!taskId(id) || query.length > 240 || !Number.isInteger(offset) || offset<0 || offset>500) throw new CoreError('invalid_request')
    return this.#memory.knowledge.view(this.#knowledgeOwner(principal),id,query.trim(),offset)
  }

  removeDocument(principal: Principal, id: string) {
    const owner=this.#knowledgeOwner(principal)
    if (!taskId(id)) throw new CoreError('invalid_request')
    if (this.#learning.active(id)) throw new CoreError('busy')
    this.#memory.knowledge.remove(owner,id)
  }

  documentLearning(principal: Principal,id: string,body?: Record<string,unknown>) {
    const owner=this.#knowledgeOwner(principal)
    if(!taskId(id))throw new CoreError('invalid_request')
    return body ? this.#learning.start(owner,id,body) : this.#learning.list(owner,id)
  }

  learningQuote(principal: Principal,id: string,body: Record<string,unknown>) {
    const owner=this.#knowledgeOwner(principal)
    if(!taskId(id))throw new CoreError('invalid_request')
    return this.#learning.quote(owner,id,body)
  }

  study(principal: Principal,id: string,body?: Record<string,unknown>) {
    const owner=this.#knowledgeOwner(principal)
    if(!taskId(id))throw new CoreError('invalid_request')
    return body ? this.#learning.manage(owner,id,body) : this.#learning.view(owner,id)
  }

  learningDiagnostics(principal:Principal,id:string) {
    const owner=this.#knowledgeOwner(principal)
    if(!taskId(id))throw new CoreError('invalid_request')
    return this.#learning.diagnostics(owner,id)
  }

  learningSynthesis(principal:Principal,id:string,body:Record<string,unknown>,estimate:boolean) {
    const owner=this.#knowledgeOwner(principal)
    if(!taskId(id))throw new CoreError('invalid_request')
    return estimate ? this.#learning.synthesisQuote(owner,id,body) : this.#learning.startSynthesis(owner,id,body)
  }

  async importDocument(principal: Principal, mime: string, name: string, bytes: Buffer, signal: AbortSignal) {
    const owner = this.#knowledgeOwner(principal)
    if (this.#memory.agents.halted(owner)) throw new CoreError('forbidden')
    if (this.#import) throw new CoreError('busy')
    if (!documentMimes.some((item)=>item===mime) || !bytes.length) throw new DocumentError('format')
    if (!name || name.length>180 || /[\\/\p{Cc}]/u.test(name)) throw new CoreError('invalid_request')
    let text = ''
    try { if (mime!=='application/pdf' && mime!==docxMime) text = new TextDecoder('utf-8',{fatal:true}).decode(bytes) }
    catch { throw new DocumentError('format') }
    const controller = new AbortController()
    this.#import = controller
    const combined = AbortSignal.any([signal,controller.signal])
    try {
      const document = await this.#tools.document({mime,name,bytes,text},combined)
      combined.throwIfAborted()
      if (this.#memory.agents.halted(owner)) throw new CoreError('forbidden')
      return this.#memory.knowledge.save(owner,document,'').document
    } finally { this.#import = undefined }
  }

  start(principal: Principal, data: Record<string, unknown>, voiceSession?: string, schedule?: ScheduledAuthority) {
    const owner = this.#principal(principal, true)
    const requested = readAgentRequest(data)
    const store = this.#memory.agents
    const prefs = store.preferences(owner)
    const group = voiceSession ?? this.#memory.agentVoiceGroup(requested.conversation, requested.id) ?? agentChargeGroup(requested.id)
    const request = requested.adaptive && prefs.strategy === 'adaptive' ? {
      ...requested, models: this.#modelsFor(owner, { ...prefs, models: requested.models, budgetCents: requested.budgetCents }, requested.goal, group),
    } : requested
    const existing = store.row(owner, request.id)
    if (existing) {
      if (existing.goal !== request.goal || existing.conversation !== request.conversation) throw new CoreError('conflict')
      return { id: existing.id, state: existing.state }
    }
    if (this.#active) throw new CoreError('busy')
    schedule?.check()
    if ((request.browser || request.fallback) && (principal.channel!=='local-web' || schedule)) throw new CoreError('forbidden')
    const conversation = this.#memory.find(owner, request.conversation)
    if (!conversation) throw new CoreError('not_found')
    assertNoMemorySecrets(request.goal)
    const cloud = Object.values(request.models).some((model) => model !== MOCK_MODEL)
    if (cloud) {
      if (!channelAllows(principal, 'cloud')) throw new CoreError('cloud_consent')
      if (!request.cloud || conversation.model === MOCK_MODEL) throw new CoreError('cloud_consent')
      this.#memory.requireCloudConsent(owner, request.conversation, true)
    }
    for (const model of Object.values(request.models)) {
      const route = this.#models.get(model)
      if (!route) throw new CoreError('model_not_allowed')
      if (!route.client) throw new CoreError('cloud_disabled')
    }
    if (request.budgetCents > this.#memory.billing.report(owner).limits.requestCents) throw new CoreError('budget_limit')
    if (request.memory) {
      if (!channelAllows(principal, 'memory')) throw new CoreError('memory_consent')
      this.#memory.requireMemoryAccess(owner, request.conversation, [], false)
    }
    const policy = this.#memory.internetPolicy(owner)
    if (request.publicQuery || request.publicUrls?.length) {
      if (!channelAllows(principal, 'internet')) throw new CoreError('internet_consent')
      if (policy.mode === 'off') throw new CoreError('internet_off')
      if (request.publicQuery) this.#tools.validate({ kind: 'search', target: request.publicQuery, language: request.locale, confirmed: true })
      const validateUrl=(target: string)=>{
        this.#tools.validate({ kind:'fetch',target,language:request.locale,confirmed:true })
        return publicTarget(target).href
      }
      if (request.publicUrls) request.publicUrls=[...new Set(request.publicUrls.map(validateUrl))]
      if (request.fallback) {
        assertNoMemorySecrets(request.fallback.identifier)
        const alternatives=[...new Set(request.fallback.urls.map(validateUrl))].filter((target)=>!request.publicUrls?.includes(target))
        if (!alternatives.length || alternatives.some((target)=>!isOfficial(target))) throw new CoreError('internet_target')
        request.fallback={...request.fallback,urls:alternatives}
      }
    }
    const generation = Object.fromEntries(agentRoles.map((role) => [role, store.generation(owner, role)])) as Job['generation']
    if (!agentRoles.every((role) => store.allowed(owner, role, generation[role]))) {
      store.audit(owner, null, null, 'task', 'blocked')
      throw new CoreError('forbidden')
    }
    store.create(owner, request, () =>
      this.#memory.writeAgentTurn(owner, request.conversation, request.id, request.goal, request.locale, false, voiceSession))
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(this.#timeout)
    const signal = AbortSignal.any([controller.signal, deadline, ...(principal.channel === 'local-web' ? [] : [principal.signal])])
    const job: Job = { owner, request, generation, controller, deadline, signal, principal,
      group,
      provider: request.publicQuery || request.publicUrls?.length || schedule?.sources.length ? policy.provider : undefined, operations: 0, finished: Promise.resolve(), schedule }
    this.#active = job
    job.finished = Promise.resolve().then(() => this.#run(job)).finally(() => { this.#active = undefined })
    // The accepted request owns the work. Report database failures without logging task data.
    void job.finished.catch(() => { console.error('[mansur] agent_storage_error') })
    return { id: request.id, state: 'running' as const }
  }

  control(principal: Principal, input: Record<string, unknown>) {
    const owner = this.#principal(principal, true)
    const command = readAgentControl(input)
    if (principal.channel !== 'local-web' && command.action !== 'cancel' && command.action !== 'stop') throw new CoreError('forbidden')
    const store = this.#memory.agents
    if (command.action === 'cancel') {
      if (!store.row(owner, command.id)) throw new CoreError('not_found')
      if (this.#active?.request.id === command.id) {
        store.audit(owner, command.id, null, 'owner', 'cancel')
        this.#active.controller.abort()
      }
    } else {
      store.change(owner, command)
      if (command.action === 'stop' || 'role' in command && command.role === 'master') {
        this.#factory?.halt(owner)
      }
      if (command.action === 'stop') {
        this.#import?.abort(new CoreError('forbidden'))
        void this.#learning.stop(owner).catch(()=>{console.error('[mansur] learning_storage_error')})
      }
      if (command.action === 'stop' || 'role' in command && (command.role === 'master' || command.role === 'reviewer')) this.#academy?.halt(owner)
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

  waitFor(task: string) {
    return this.#active?.request.id === task ? this.#active.finished : Promise.resolve()
  }

  recoverScheduledReport(owner: string, task: AgentTask, locale: AgentRequest['locale']) {
    const report = task.report
    if (task.state !== 'interrupted' || !report) return false
    return this.#memory.agents.recoverReport(owner, task.id, () => {
      this.#memory.finishAgentTurn(task.conversation, task.id, 'completed', reportText(report, locale), task.evidence.map(({ source }) => source))
    })
  }

  async stop() {
    const active = this.#active
    active?.controller.abort()
    this.#import?.abort(new CoreError('forbidden'))
    await Promise.all([active?.finished,this.#learning.stop()])
  }

  #check(job: Job, role: AgentRole) {
    job.signal.throwIfAborted()
    if (!permits(job.principal, 'agents:manage')) throw new CoreError('forbidden')
    job.schedule?.check()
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
    const guidance = phase === 'review' ? workflowGuidance(this.#memory.accountability.workflow(owner).profile) : ''
    const modelRequest: ModelRequest = { locale: request.locale, maxOutputTokens, signal, messages,
      ...(diagnostics && { structured: stageFormat(phase) }),
      instructions: [roleInstructions(role, phase, request.locale), systemClock(), guidance].filter(Boolean).join('\n') }
    try {
      if (route.provider !== 'mock' && diagnostics) {
        this.#cloud(job, role)
        assertNoMemorySecrets(messages[0].content)
        const now = Date.now()
        const tariff = currentTariff(route.id, now)
        if (!tariff) throw new CoreError('price_unknown')
        const floor = maximumCost(tariff, 0, maxOutputTokens)
        this.#memory.billing.check(owner, floor, now, job.group)
        job.schedule?.budget(floor, 'text')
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
        const maxNanos = maximumCost(tariff, count, output)
        const charge = store.reserve(owner, request.id, id, role, operation, 'model',
          { model: route.id, tariffVersion: tariff.version, maxNanos, openedAt: Date.now(), group: job.group },
          () => { this.#check(job, role); job.schedule?.budget(maxNanos, 'text') })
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
      store.closeAssignment(owner, request.id, id, role, phase, job.signal.aborted && !job.deadline.aborted ? 'cancelled' : 'failed',
        undefined, job.deadline.aborted ? 'timeout' : failure(error))
      throw error
    }
  }

  #publicPlan(request: AgentRequest): PublicSearchPlan | undefined {
    if (!request.publicQuery) return
    const language = researchLanguage(request.publicQuery, request.locale)
    const projected = publicResearchPlan(request.goal, language)
    return projected?.queries[0].target === request.publicQuery ? projected :
      reviewedResearchPlan(request.publicQuery, language, request.publicQuery)
  }

  async #evidence(job: Job, assignment: Assignment, plan: AgentPlan,
    followup?: { plan: PublicSearchPlan; earlier: readonly AgentEvidence[] }) {
    const { owner, request, provider, signal } = job
    const { role, id } = assignment
    const store = this.#memory.agents
    const tools = this.#tools
    if (role !== 'researcher') throw new CoreError('forbidden')
    const sources = job.schedule?.sources ?? request.publicUrls ?? []
    const web = plan.web && Boolean(provider && (request.publicQuery || sources.length))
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
        { model: braveChargeModel, tariffVersion: braveTariffVersion, maxNanos: rate, openedAt: Date.now(), group: job.group },
        () => { this.#check(job, role); job.schedule?.budget(rate, 'search') })
      operation.rate = rate
    }, () => { if (!allowed('web.fetch')) throw new CoreError('internet_consent') },true)
    const authority = { grants: new Set<ToolName>([...(web ? ['web.search', 'web.fetch'] as const : []),
      ...(plan.memory && request.memory ? ['memory.search'] as const : [])]), allowed,
    record: (tool: ToolName, outcome: ToolOutcome, diagnostic?: ReadFailure) => {
      if (outcome === 'started') {
        operation = { id: this.#openOperation(job, assignment, tool) }
        return
      }
      const key = operation?.id ?? randomUUID()
      const settlement = operation?.rate === undefined ? undefined : outcome === 'done' ? { costNanos: operation.rate } : 'unconfirmed'
      store.operation(owner, request.id, id, role, key, tool, outcome, settlement)
      if (diagnostic) this.#memory.knowledge.failure(owner,request.id,diagnostic)
      operation = undefined
    } }
    if (plan.memory && request.memory) {
      memories = await router.run('memory.search', { text: request.goal }, authority, signal)
      this.#memory.requireMemoryAccess(owner, request.conversation, memories, false)
      store.recordMemories(request.id, id, memories)
    }
    if (web && sources.length) {
      const fetch = async (target: string,browser=false) => {
        this.#check(job, role)
        try {
          return await router.run('web.fetch', {target,exact:true,browser},authority,signal)
        } catch (error) {
          this.#check(job,role)
          if (!(error instanceof DocumentError)) throw error
          return undefined
        }
      }
      const commit = (page: Evidence) => {
        try {
          const indexed = page.document && this.#memory.knowledge.save(owner,page.document,request.goal,request.id)
          gaps ||= indexed?.document.coverage==='partial'
          const picked=indexed?.draft.study?.references.map(({quote})=>quote).join('\n')
          const text = usableText(indexed ? picked : page.text, 3000)
          const doc=indexed?.document
          const review=doc && {revised:doc.revised,effective:doc.effective,coverage:doc.coverage,sections:doc.sections,
            inspected:indexed?.draft.study?.scanned ?? 0,edition:doc.fallback?.edition}
          if (text) evidence.push({ id: evidence.length + 1, source: { ...page.source, title: usableText(page.source.title, 180),document:review }, text })
        } catch (error) {
          if (!(error instanceof CoreError && error.code==='body_limit')) throw error
          this.#memory.knowledge.failure(owner,request.id,{target:page.source.url,reason:'size'})
        }
      }
      for (const target of sources) {
        const page=await fetch(target,Boolean(request.browser))
        if (page?.source.url!==target) continue
        if (isMetadataCard(target)) this.#memory.knowledge.failure(owner,request.id,{target,reason:'metadata_only'})
        else commit(page)
      }
      if (!evidence.length && request.fallback) {
        const candidates: Evidence[]=[]
        const expected={...request.fallback}
        let reference: string | undefined
        for (const target of expected.urls) {
          const page=await fetch(target)
          if (!page?.document) continue
          const doc=page.document
          if (!matchesIdentity(doc,expected.identifier)) {
            this.#memory.knowledge.failure(owner,request.id,{target,reason:'identity'})
            continue
          }
          if (isMetadataCard(target)) {
            if (!expected.revised && doc.info.revised || !expected.effective && doc.info.effective) reference=target
            expected.revised ??=doc.info.revised
            expected.effective ??=doc.info.effective
            this.#memory.knowledge.failure(owner,request.id,{target,reason:'metadata_only'})
          } else candidates.push(page)
        }
        for (const page of candidates) {
          const doc=page.document!
          const edition=compareEdition(doc.info,expected)
          doc.info.fallback={original:sources[0],identifier:expected.identifier,edition,...(expected.revised || expected.effective ?
            {reference:{revised:expected.revised,effective:expected.effective,source:reference}} : {})}
          commit(page)
        }
        // Matching identifiers and date fields are evidence about this copy, not a current-edition attestation.
        gaps=true
      }
      store.recordEvidence(request.id, id, evidence)
      gaps ||= evidence.length !== sources.length
    } else if (web && provider && request.publicQuery) {
      const searchPlan = followup?.plan ?? this.#publicPlan(request)
      if (!searchPlan) throw new CoreError('invalid_request')
      const first = searchPlan.queries[0]
      const result = await collectEvidence({ kind: 'search', confirmed: true, ...first }, provider, router, authority, signal, () => {},
        searchPlan, { preferOfficial: true, ...(followup && { followup: true, readLimit: 3, searchLimit: 1,
          exclude: new Set(followup.earlier.map(({ source }) => source.url)) }) })
      gaps = result.gaps
      for (const { source, text, document } of result.evidence) {
        const url = researchLink(source.url)
        if (!url) continue
        try { assertNoMemorySecrets(decodeURIComponent(url.href)) } catch { continue }
        const excerpt = source.read ? usableText(text, 1600) : ''
        if (excerpt && document) {
          try { this.#memory.knowledge.save(owner,document,searchPlan.queries[0].target,request.id) }
          catch (error) {
            if (!(error instanceof CoreError && error.code==='body_limit')) throw error
            this.#memory.knowledge.failure(owner,request.id,{target:url.href,reason:'size'})
          }
        }
        evidence.push({ id: (followup?.earlier.length ?? 0) + evidence.length + 1, source: { ...source, url: url.href,
          title: usableText(source.title, 180) || url.hostname, read: Boolean(excerpt) }, text: excerpt })
      }
      store.recordEvidence(request.id, id, evidence)
    }
    return { evidence, gaps: gaps || !evidence.some(({ source }) => source.read), hasMemory: memories.length > 0 }
  }

  async #review(job: Job, candidates: { accepted: AgentClaim[]; rejected: number }, evidence: AgentEvidence[], gaps: boolean, completedFollowup?: AgentReview['followup']) {
    return this.#assignment(job, 'reviewer', 'review', async (assignment): Promise<AgentReview> => {
      const answer = await this.#model(job, assignment, { goal: job.request.goal, evidence, claims: candidates.accepted, gaps })
      const accepted = candidates.accepted.filter((_, index) => !answer.reject.includes(index))
      const focus = followupFocus.find((item) => item === answer.followup?.focus)
      const language = searchLanguages.find((item) => item === answer.followup?.language)
      const reason = usableText(answer.followup?.reason, 280)
      const arithmetic = answer.calculation ? checkArithmetic(answer.calculation, accepted) : undefined
      return { accepted, rejected: candidates.rejected + candidates.accepted.length - accepted.length,
        concerns: usableText(answer.concerns, 600), disputed: answer.disputed === true,
        followup: completedFollowup ?? (focus && language && reason ? { focus, language, reason } : undefined), arithmetic,
        insufficient: gaps || !accepted.length || answer.insufficient === true || Boolean(completedFollowup && focus && reason) || arithmetic === 'incorrect' || arithmetic === 'unsupported' }
    })
  }

  async #run(job: Job) {
    const { request, owner } = job
    const store = this.#memory.agents
    const kk = request.locale === 'kk'
    let state: Exclude<TaskState, 'running'> = 'completed'
    let error: ErrorCode | undefined
    try {
      const plan = await this.#assignment(job, 'master', 'plan', async (assignment): Promise<AgentPlan> => {
        const web = Boolean(job.provider)
        if (request.publicUrls?.length) return { web, memory:request.memory, needsOwner:false,
          summary:kk ? 'Рұқсат етілген мекенжайларды ашып, дерек пен редакцияны тексеру.' :
            'Прочитать разрешённые адреса и сверить содержание и редакцию.' }
        const data = await this.#model(job, assignment, { goal: request.goal, web, memory: request.memory })
        return { summary: usableText(data.summary, 500), web: web && (data.web || Boolean(job.schedule?.sources.length || request.publicUrls?.length)), memory: request.memory && data.memory,
          needsOwner: data.needsOwner === true, newRole: usableText(data.newRole, 300) || undefined }
      })
      if (plan.newRole && !job.schedule) this.#factory?.consider(job.principal, plan.newRole, request.locale)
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
        if (request.publicUrls?.length && !evidence.length) return { accepted:[],rejected:0 }
        const data = await this.#model(job, assignment, { goal: request.goal, evidence, gaps })
        return verifiedClaims(data.claims, evidence)
      })
      if (request.publicUrls?.length && !evidence.length) {
        const summary = kk ? 'Рұқсат етілген мекенжайлардан мәтін оқылмады.' : 'Текст по разрешённым адресам прочитать не удалось.'
        await this.#assignment(job,'reviewer','review',async (): Promise<AgentReview> =>
          ({ accepted:[],rejected:0,concerns:summary,disputed:false,insufficient:true }))
        await this.#assignment(job,'master','report',async (): Promise<AgentReport> =>
          ({ summary,claims:[],insufficient:true,needsOwner:true }))
        return
      }
      let review = await this.#review(job, candidates, evidence, gaps)
      const basePlan = plan.web ? this.#publicPlan(request) : undefined
      if (review.followup || ((review.rejected || review.disputed || review.insufficient) && evidence.some(({ source }) => source.read))) {
        let completedFollowup: AgentReview['followup']
        const refined = await this.#assignment(job, 'researcher', 'refine', async (assignment) => {
          if (basePlan && review.followup) {
            const { focus, language } = review.followup
            const planForGap = [language, ...searchLanguages.filter((item) => item !== language)]
              .map((variant) => followupPublicPlan(basePlan, focus, variant))
              .find(({ queries: [next] }) => !basePlan.queries.some((previous) =>
                previous.target === next.target && previous.language === next.language))
            if (planForGap) {
              const additional = await this.#evidence(job, assignment, { ...plan, memory: false },
                { plan: planForGap, earlier: evidence })
              completedFollowup = { ...review.followup, language: planForGap.language }
              evidence = [...evidence, ...additional.evidence]
              gaps = gaps && additional.gaps
            }
          }
          const data = await this.#model(job, assignment, { goal: request.goal, evidence, review, gaps })
          return verifiedClaims(data.claims, evidence)
        })
        const accepted = completedFollowup ? verifiedClaims([...refined.accepted, ...review.accepted], evidence).accepted : refined.accepted
        review = await this.#review(job, { accepted, rejected: refined.rejected + review.rejected }, evidence, gaps, completedFollowup)
      }
      await this.#assignment(job, 'master', 'report', async (assignment): Promise<AgentReport> => {
        const model = await this.#model(job, assignment, { goal: request.goal,
          claims: review.accepted.map(({ id, quote }, index) => ({ ref: index + 1, id, quote })),
          sources: evidence.filter(({ id }) => review.accepted.some((claim) => claim.id === id))
            .map(({ id, source: { title, official, publishedAt, retrievedAt, document } }) => ({ id, title, official, publishedAt, retrievedAt, document })),
          gaps: review.insufficient, disputed: review.disputed, review: review.concerns, arithmetic: review.arithmetic, searchProvider: job.provider ?? null, sourceCount: evidence.length })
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
      state = job.signal.aborted && !job.deadline.aborted ? 'cancelled' : 'failed'
      error = job.deadline.aborted ? 'timeout' : state === 'cancelled' ? undefined : failure(problem)
    } finally {
      const task = store.detail(owner, request.id)
      const report = state === 'completed' ? task?.report : undefined
      store.end(owner, request.id, state, error, () => {
        this.#memory.finishAgentTurn(request.conversation, request.id, state,
          report ? reportText(report, request.locale) : '', report ? task?.evidence.map(({ source }) => source) ?? [] : [])
      })
    }
  }
}
