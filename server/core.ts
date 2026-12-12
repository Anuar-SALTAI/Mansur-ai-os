import { Accountability } from './accountability/service.ts'
import { AgentAcademy } from './academy/service.ts'
import { AgentFactory } from './factory/service.ts'
import { randomUUID } from 'node:crypto'
import { MasterAgent } from './agents/service.ts'
import { internetModes, type ResearchInput, type ResearchProgress } from '../shared/internet.ts'
import { publicResearchPlan, researchLanguage, reviewedResearchPlan, type PublicSearchPlan } from '../shared/research-plan.ts'
import { isMemoryCategory, memoryQuestion, memoryTextLimit, onboardingLimit, parseMemoryCommand, type MemoryActivity, type MemoryPreview, type MemorySource } from '../shared/persistent-memory.ts'
import type { VoiceReport } from '../shared/voice.ts'
import { sttConsent, ttsConsent, readVoiceTiming, type VoiceTiming } from '../shared/voice.ts'
import { VOICE_REPLY_MAX_TOKENS, VOICE_REPLY_MIN_TOKENS, cloudConsentModes, continuationText, isReplyProfile, MOCK_MODEL, replyProfiles, type ReplyProfile, type CloudState, type Locale, type ProviderStatus, type Settings, type BudgetLimit,
  type TurnError, type TurnEvent, type TurnStatus, type Usage } from '../shared/protocol.ts'
import { channelAllows, permits, type Operation, type Principal } from './access.ts'
import { validLimits, type Reservation, type Settlement } from './billing.ts'
import { buildContext } from './context.ts'
import { CoreError } from './errors.ts'
import { systemDiagnostics,type LocalServices } from './diagnostics.ts'
import type { SystemDiagnostics } from '../shared/diagnostics.ts'
import type { Memory } from './memory.ts'
import { assertNoMemorySecrets, memoryData, readMemoryDraft } from './persistent-memory.ts'
import { extractMemory, extractionInstructions, memoryCandidates } from './memory-extraction.ts'
import { answerMemory, guardMemoryClaim, localMemoryReply, memoryInstructions, memoryMutationQuery } from './memory-reply.ts'
import { PublicReply } from './public-reply.ts'
import { persona } from './persona.ts'
import { guardVoiceClaim } from './voice-claims.ts'
import { ProviderError, type ModelRequest } from './providers/model.ts'
import type { CloudRoute, ModelRouter } from './providers/router.ts'
import { currentTariff, maximumCost, MAX_CLOUD_INPUT_TOKENS, outputTokenLimit, usageCost } from './tariffs.ts'
import { collectEvidence, localResearch, researchData, researchInstructions, sourceOnly, type InternetTools, type ToolName } from './internet/tools.ts'
import { braveChargeModel, braveTariffVersion } from './internet/tariffs.ts'
import type { Evidence } from './internet/sources.ts'
import { systemClock } from './clock.ts'
import { Autonomy } from './autonomy/service.ts'
import { scheduleDraft } from './autonomy/calendar.ts'

type TurnInput = { conversationId: string; turnId: string; text: string; locale: Locale; cloudConsent?: boolean; continuedFrom?: string; voiceSession?: string; handsFree?: boolean; voiceTiming?: VoiceTiming; memoryReview?: boolean; research?: ResearchInput; direct?: boolean }
type ActiveTurn = Pick<TurnInput, 'conversationId' | 'turnId'> & {
  userId: string
  controller: AbortController
  finished: Promise<void>
  memoryIds: readonly string[]
  cloudMemory: boolean
  research?: true
  cloudResearch?: boolean
}

const RESPONSE_LIMIT = 256 * 1024
const STREAM_CHUNK = 8 * 1024
const CHECKPOINT_INTERVAL = 1_000
const replyTimeout: Record<ReplyProfile, number> = { short: 90_000, standard: 180_000, detailed: 360_000, deep: 600_000 }

async function withAbort<T>(work: () => Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  let abort: () => void = () => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([work(), cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function check(principal: Principal, operation: Operation) {
  if (!permits(principal, operation)) throw new CoreError('forbidden')
}

export class MansurCore {
  readonly agents: MasterAgent
  readonly factory: AgentFactory
  readonly academy: AgentAcademy
  readonly accountability: Accountability
  readonly autonomy: Autonomy
  readonly #memory: Memory
  readonly #router: ModelRouter
  readonly #timeoutMs: number | undefined
  readonly #voiceAvailability?: () => VoiceReport['available']
  readonly #internet?: InternetTools
  #cloud: CloudState
  #active: ActiveTurn | undefined

  constructor(memory: Memory, router: ModelRouter, timeoutMs?: number, voiceAvailability?: () => VoiceReport['available'], internet?: InternetTools) {
    this.#memory = memory
    this.factory = new AgentFactory(memory, router, (owner, id) => this.academy.invalidate(owner, id))
    this.academy = new AgentAcademy(memory, router, this.factory, (owner, id) => this.factory.halt(owner, id))
    this.agents = new MasterAgent(memory, router, internet, undefined, this.factory, this.academy)
    this.accountability = new Accountability(memory, this.factory, this.academy)
    this.autonomy = new Autonomy(memory, this.agents, internet, Date.now,
      (owner, now, zone, halted) => this.accountability.tick(owner, now, zone, halted))
    this.#router = router
    this.#timeoutMs = timeoutMs
    this.#voiceAvailability = voiceAvailability
    this.#internet = internet
    this.#cloud = router.options().some((option) => option.provider !== 'mock' && option.available) ? 'unchecked' : 'disabled'
  }

  memoryPage(principal: Principal, query: { text: string; category?: string; offset: number; conversation?: string }) {
    check(principal, 'memory:read')
    const { text, category, offset, conversation } = query
    if (text.length > 200 || (category !== undefined && !isMemoryCategory(category)) || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000) {
      throw new CoreError('invalid_request')
    }
    const thread = conversation ? this.#memory.find(principal.userId, conversation) : undefined
    if (conversation && !thread) throw new CoreError('not_found')
    return { ...this.#memory.persistent.page(principal.userId, text.trim(), category, offset), dialogueEnabled: thread?.memoryEnabled }
  }

  exportMemory(principal: Principal) {
    check(principal, 'memory:read')
    return { version: 1, exportedAt: Date.now(), entries: this.#memory.persistent.export(principal.userId) }
  }

  setMemoryPolicy(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'memory:write')
    const { enabled, cloudAllowed, confirmed, capture, autoConfirmed, speechAllowed, speechConfirmed } = values
    if (typeof enabled !== 'boolean' || typeof cloudAllowed !== 'boolean' || (!enabled && cloudAllowed) ||
      (capture !== undefined && capture !== 'review' && capture !== 'auto') ||
      (speechAllowed !== undefined && typeof speechAllowed !== 'boolean') || (!enabled && speechAllowed)) throw new CoreError('invalid_request')
    const previous = this.#memory.persistent.policy(principal.userId)
    if (cloudAllowed && !previous.cloudAllowed && confirmed !== true) throw new CoreError('memory_consent')
    if (capture === 'auto' && previous.capture !== 'auto' && (!enabled || autoConfirmed !== true)) throw new CoreError('memory_consent')
    if (speechAllowed && !previous.speechAllowed && speechConfirmed !== true) throw new CoreError('memory_consent')
    const policy = this.#memory.persistent.setPolicy(principal.userId, {
      enabled, cloudAllowed, capture: enabled ? capture ?? previous.capture : 'review',
      speechAllowed: enabled && Boolean(speechAllowed ?? previous.speechAllowed),
    })
    if (previous.enabled && !enabled) this.#invalidateMemory(principal.userId)
    else if (previous.cloudAllowed && !cloudAllowed) this.#invalidateMemory(principal.userId, { cloud: true })
    return policy
  }

  memoryOnboarding(principal: Principal, text: string) {
    check(principal, 'memory:write')
    if (!text.trim() || text.length > onboardingLimit) throw new CoreError('invalid_request')
    if (!this.#memory.persistent.policy(principal.userId).enabled) throw new CoreError('memory_consent')
    return this.#memory.persistent.capture(principal.userId, extractMemory(text), { kind: 'onboarding' }, true)
  }

  resolveMemoryProposals(principal: Principal, ids: readonly string[], accept: boolean, confirmed: boolean, sensitive: boolean) {
    check(principal, 'memory:write')
    const changed = this.#memory.persistent.resolveProposals(principal.userId, ids, accept, confirmed, sensitive)
    for (const { id } of changed) this.#invalidateMemory(principal.userId, { record: id })
    const entries = changed.map(({ id, title, text, revision, project }) => ({ id, title, text, revision, project }))
    return { processed: ids.length, saved: entries.length, entries }
  }

  memoryRevisions(principal: Principal, id: string) {
    check(principal, 'memory:read')
    return this.#memory.persistent.revisions(principal.userId, id)
  }

  setDialogueMemory(principal: Principal, id: string, enabled: boolean) {
    check(principal, 'memory:write')
    const result = this.#memory.setDialogueMemory(principal.userId, id, enabled)
    if (!enabled) this.#invalidateMemory(principal.userId, { conversation: id })
    return result
  }

  memoryPreview(principal: Principal, text: string, conversation?: string): MemoryPreview {
    check(principal, 'memory:read')
    const { userId } = principal
    const command = parseMemoryCommand(text)
    if (!command) throw new CoreError('invalid_request')
    const thread = conversation ? this.#memory.find(userId, conversation) : undefined
    if (conversation && !thread) throw new CoreError('not_found')
    if (!this.#memory.persistent.policy(userId).enabled || thread?.memoryEnabled === false) throw new CoreError('memory_consent')
    if (command.kind === 'remember') {
      const prior = !command.text && conversation ? this.#memory.memorySource(userId, conversation) : undefined
      const content = command.text ?? prior?.input ?? ''
      assertNoMemorySecrets(content)
      const suggested = Array.from(content).slice(0, memoryTextLimit / 2).join('').slice(0, memoryTextLimit)
      const source: MemorySource = conversation ? { kind: 'conversation', conversationId: conversation, turnId: prior?.id } : { kind: 'manual' }
      return { command: command.kind, text: suggested, source }
    }
    if (command.kind === 'recall') {
      const recent = command.previous ? this.#memory.list(userId).conversations
        .filter(({ id }) => id !== conversation).slice(0, 5).map(({ id, title, updatedAt }) => ({ id, title, updatedAt })) : undefined
      return { command: command.kind, category: command.category, recent }
    }
    return { command: command.kind }
  }

  saveMemory(principal: Principal, values: Record<string, unknown>, id?: string) {
    check(principal, 'memory:write')
    if (values.confirmed !== true) throw new CoreError('memory_consent')
    const draft = readMemoryDraft(values)
    const revision = id ? this.#revision(values.revision) : undefined
    let source: MemorySource = { kind: 'manual' }
    if (!id && values.source !== undefined) {
      const candidate = values.source
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new CoreError('invalid_request')
      const { kind, conversationId, turnId, url } = candidate as Record<string, unknown>
      if (kind === 'conversation') {
        if (typeof conversationId !== 'string' || !this.#memory.find(principal.userId, conversationId) ||
          (turnId !== undefined && (typeof turnId !== 'string' || !this.#memory.memorySource(principal.userId, conversationId, turnId)))) {
          throw new CoreError('not_found')
        }
        source = { kind, conversationId, turnId: turnId as string | undefined }
      } else if (kind === 'research') {
        if (typeof conversationId !== 'string' || typeof turnId !== 'string' || typeof url !== 'string' ||
          !this.#memory.find(principal.userId, conversationId)) throw new CoreError('not_found')
        const turn = this.#memory.getTurn(conversationId, turnId)
        const result = turn?.status === 'completed' && turn.researchSources?.find((item) => item.url === url)
        if (!result) throw new CoreError('not_found')
        source = { kind, conversationId, turnId, url: result.url, retrievedAt: result.retrievedAt, publishedAt: result.publishedAt }
      } else if (kind !== 'manual') throw new CoreError('invalid_request')
    }
    const saved = this.#memory.persistent.save(principal.userId, draft, source, id && revision ? { id, revision } : undefined)
    if (id) this.#invalidateMemory(principal.userId, { record: id })
    return saved
  }

  deleteMemory(principal: Principal, id: string, values: Record<string, unknown>) {
    check(principal, 'memory:write')
    if (values.confirmed !== true) throw new CoreError('memory_consent')
    this.#memory.persistent.remove(principal.userId, id, this.#revision(values.revision))
    this.#invalidateMemory(principal.userId, { record: id })
  }

  #revision(value: unknown) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new CoreError('invalid_request')
    return value
  }

  #invalidateMemory(owner: string, { conversation, record, cloud }: { conversation?: string; record?: string; cloud?: true } = {}) {
    this.agents.invalidate(owner, 'memory', conversation)
    const active = this.#active
    if (!active?.memoryIds.length || active.userId !== owner || (cloud && !active.cloudMemory) ||
      (conversation && active.conversationId !== conversation) || (record && !active.memoryIds.includes(record))) return
    active.controller.abort()
  }

  providerStatus(principal: Principal): ProviderStatus {
    check(principal, 'provider:status')
    return { provider: 'mock', state: 'local' }
  }

  diagnostics(principal:Principal,services:LocalServices):SystemDiagnostics {
    if(principal.channel!=='local-web')throw new CoreError('forbidden')
    check(principal,'settings:read')
    const owner=principal.userId
    let storage:ReturnType<Memory['diagnostics']>|undefined
    try { storage=this.#memory.diagnostics(owner) } catch { /* Report integrity failure without database details. */ }
    let finance:SystemDiagnostics['finance']={reservedNanos:null,unknownCount:null,restoreFence:null}
    let halted=true
    try {
      const journal=this.#memory.billing.report(owner)
      finance={reservedNanos:journal.pendingNanos,unknownCount:journal.unconfirmedReserveCount ?? null,restoreFence:Boolean(this.#memory.billing.recoveryStatus())}
      halted=this.#memory.agents.halted(owner)
    } catch { /* Keep unknown values distinct from confirmed zero. */ }
    return systemDiagnostics(storage,services,finance,
      this.#router.options().filter(({provider,available})=>provider==='openai' && available).length,halted)
  }

  settings(principal: Principal): Settings {
    check(principal, 'settings:read')
    const internet = this.#internetSettings(principal.userId)
    const billing = this.#memory.billing.report(principal.userId)
    return { models: this.#router.options().filter(({ provider }) => provider === 'mock' || channelAllows(principal, 'cloud')),
      cloud: channelAllows(principal, 'cloud') ? this.#cloud : 'disabled', agentPreferences: this.agents.preferences(principal),
      ...(principal.channel !== 'local-web' && { remoteFlags: principal.flags }),
      cloudConsentMode: this.#memory.cloudConsentMode(principal.userId),
      replyProfile: this.#memory.replyProfile(principal.userId), billing: principal.channel === 'local-web' ? billing : { ...billing, pending: [] },
      ...(internet && channelAllows(principal, 'internet') && { internet }) }
  }

  #internetSettings(owner: string) {
    if (!this.#internet) return
    const policy = this.#memory.internetPolicy(owner)
    const costs = this.#memory.billing.searchCosts(owner)
    let braveRateNanos: number | null = null
    try { braveRateNanos = this.#internet.rate('brave') } catch { /* An unapproved price is displayed as unavailable. */ }
    return { ...policy, braveRateNanos, availableProviders: this.#internet.providers(), searchDayNanos: costs.day,
      searchMonthNanos: costs.month, searchReservedNanos: costs.reserved }
  }

  setInternetPolicy(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    const mode = internetModes.find((item) => item === values.mode)
    const provider = this.#internet?.providers().find((item) => item === values.provider)
    if (!mode || !provider) throw new CoreError('invalid_request')
    const previous = this.#memory.internetPolicy(principal.userId)
    const changed = previous.mode !== mode || previous.provider !== provider
    if (changed && mode !== 'off' && values.confirmed !== true) throw new CoreError('internet_consent')
    this.#memory.setInternetPolicy(principal.userId, mode, provider)
    if (changed) this.agents.invalidate(principal.userId, 'internet')
    if (changed && this.#active?.research && this.#active.userId === principal.userId) this.#active.controller.abort()
    return this.settings(principal)
  }

  setLimits(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    if (!validLimits(values)) throw new CoreError('invalid_request')
    this.#memory.billing.setLimits(principal.userId, values)
    return this.settings(principal)
  }

  setReplyProfile(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    if (!isReplyProfile(values.profile)) throw new CoreError('invalid_request')
    this.#memory.setReplyProfile(principal.userId, values.profile)
    return this.settings(principal)
  }

  setCloudConsentMode(principal: Principal, values: Record<string, unknown>) {
    check(principal, 'settings:write')
    const mode = cloudConsentModes.find((option) => option === values.mode)
    if (!mode) throw new CoreError('invalid_request')
    if (mode === 'always' && values.confirmed !== true) throw new CoreError('cloud_consent')
    const changed = this.#memory.cloudConsentMode(principal.userId) !== mode
    this.#memory.setCloudConsentMode(principal.userId, mode)
    if (changed) {
      this.agents.invalidate(principal.userId, 'cloud')
      this.academy.halt(principal.userId)
    }
    if (changed && this.#active?.cloudResearch && this.#active.userId === principal.userId) this.#active.controller.abort()
    return this.settings(principal)
  }

  conversationCloudConsent(principal: Principal, id: string) {
    check(principal, 'conversation:read')
    const conversation = this.#memory.find(principal.userId, id)
    if (!conversation || conversation.model === MOCK_MODEL) throw new CoreError('not_found')
    return { cloudTextAllowed: conversation.cloudTextAllowed }
  }

  setConversationCloudConsent(principal: Principal, id: string, allowed: boolean) {
    check(principal, 'conversation:consent')
    const result = this.#memory.setConversationCloudConsent(principal.userId, id, allowed)
    if (!allowed) this.agents.invalidate(principal.userId, 'cloud', id)
    if (!allowed && this.#active?.cloudResearch && this.#active.userId === principal.userId && this.#active.conversationId === id) this.#active.controller.abort()
    return result
  }

  reconcile(principal: Principal, id: string, costNanos: number) {
    check(principal, 'billing:reconcile')
    this.#memory.billing.reconcile(principal.userId, id, costNanos)
    return this.settings(principal)
  }

  recoveryFinance(principal: Principal, values?: Record<string, unknown>) {
    check(principal, values ? 'billing:reconcile' : 'settings:read')
    if (values) this.#memory.billing.reconcileRecovery(principal.userId, values.costNanos, values.confirmed)
    return this.#memory.billing.recoveryStatus()
  }

  #route(model: string) {
    const route = this.#router.get(model)
    if (!route) throw new CoreError('model_not_allowed')
    if (route.provider === 'mock') return route
    if (!route.client) throw new CoreError('cloud_disabled')
    return { ...route, client: route.client }
  }

  list(principal: Principal, before?: string) {
    check(principal, 'conversation:list')
    if (before && !this.#memory.find(principal.userId, before)) throw new CoreError('not_found')
    return this.#memory.list(principal.userId, before)
  }

  create(principal: Principal, model: string = MOCK_MODEL, consent = false) {
    check(principal, 'conversation:create')
    if (model !== MOCK_MODEL && !channelAllows(principal, 'cloud')) throw new CoreError('cloud_consent')
    const route = this.#route(model)
    if (route.provider !== 'mock' && !consent) throw new CoreError('cloud_consent')
    return this.#memory.create(principal.userId, model)
  }

  detail(principal: Principal, id: string, before?: string) {
    check(principal, 'conversation:read')
    const detail = this.#memory.detail(principal.userId, id, before)
    if (!detail) throw new CoreError('not_found')
    if (before && !this.#memory.getTurn(id, before)) throw new CoreError('not_found')
    return detail
  }

  delete(principal: Principal, id: string) {
    check(principal, 'conversation:delete')
    if (this.#active?.conversationId === id && this.#active.userId === principal.userId) throw new CoreError('busy')
    if (this.agents.isUsing(principal.userId, id)) throw new CoreError('busy')
    if (!this.#memory.delete(principal.userId, id)) throw new CoreError('not_found')
  }

  cancel(principal: Principal, conversationId: string, turnId: string) {
    check(principal, 'turn:cancel')
    if (!this.#memory.find(principal.userId, conversationId)) throw new CoreError('not_found')
    const active = this.#active
    if (active?.userId === principal.userId && active.conversationId === conversationId && active.turnId === turnId) {
      active.controller.abort()
      return
    }
    const turn = this.#memory.getTurn(conversationId, turnId)
    if (!turn) throw new CoreError('not_found')
    if (turn.agentTaskId && turn.status === 'running') this.agents.control(principal, { action: 'cancel', id: turn.agentTaskId })
  }

  async stop() {
    this.autonomy.stop()
    const active = this.#active
    active?.controller.abort()
    await Promise.all([active?.finished, this.agents.stop(), this.factory.stop(), this.academy.stop()])
    this.autonomy.finalize()
  }

  async #quote(owner: string, route: CloudRoute, request: ModelRequest, group: string | undefined, handsFree: boolean) {
    const now = Date.now()
    const initialTariff = currentTariff(route.id, now)
    if (!initialTariff) throw new CoreError('price_unknown')
    const lowerOutputLimit = outputTokenLimit(initialTariff, MAX_CLOUD_INPUT_TOKENS, request.maxOutputTokens)
    const preliminary = handsFree ? Math.min(lowerOutputLimit, VOICE_REPLY_MIN_TOKENS) : lowerOutputLimit
    this.#memory.billing.check(owner, maximumCost(initialTariff, 0, preliminary), now, group)
    let count: number
    try {
      const client = route.client
      if (!client) throw new CoreError('cloud_disabled')
      count = await withAbort(() => client.countInput(request), request.signal)
    } catch (error) {
      if (error instanceof CoreError) throw error
      if (!request.signal.aborted) this.#cloud = 'error'
      throw new CoreError(error instanceof ProviderError ? error.code : request.signal.aborted ? 'timeout' : 'provider_unavailable')
    }
    request.signal.throwIfAborted()
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_CLOUD_INPUT_TOKENS) {
      throw new CoreError('invalid_request')
    }
    const openedAt = Date.now()
    const tariff = currentTariff(route.id, openedAt)
    if (!tariff) throw new CoreError('price_unknown')
    let maxOutputTokens = outputTokenLimit(tariff, count, request.maxOutputTokens)
    const minimum = handsFree ? VOICE_REPLY_MIN_TOKENS : 16
    if (maxOutputTokens < minimum) throw new CoreError('invalid_request')
    if (handsFree) {
      const allowances = this.#memory.billing.allowances(owner, openedAt, group)
      const remaining = Math.min(allowances.request, allowances.day, allowances.month)
      const affordable = Math.floor((remaining - maximumCost(tariff, count, 0)) / tariff.output)
      if (affordable < minimum) {
        this.#memory.billing.check(owner, maximumCost(tariff, count, minimum), openedAt, group)
      }
      maxOutputTokens = Math.min(maxOutputTokens, affordable)
    }
    const reservation: Reservation = { model: route.id, tariffVersion: tariff.version,
      maxNanos: maximumCost(tariff, count, maxOutputTokens), openedAt }
    return { tariff, reservation, count, maxOutputTokens }
  }

  async #runResearch(principal: Principal, model: string, input: TurnInput, research: ResearchInput, plan: PublicSearchPlan | undefined, transportSignal: AbortSignal,
    emit: (event: TurnEvent) => void | Promise<void>) {
    const { userId: owner } = principal
    const { conversationId, turnId, text, locale, voiceSession } = input
    const group = voiceSession ?? turnId
    const tools = this.#internet
    const policy = this.#memory.internetPolicy(owner)
    if (!tools || policy.mode === 'off') throw new CoreError('internet_off')
    if (policy.mode === 'confirm' && !research.confirmed) throw new CoreError('internet_consent')
    tools.validate(research)
    const explicitRate = research.kind === 'search' && !plan?.scoped && !plan?.official ? tools.rate(policy.provider) : 0
    const route = this.#route(model)
    const cloud = route.provider !== 'mock'
    const confirmed = !input.handsFree && input.cloudConsent === true
    const checkCloud = () => { if (cloud) this.#memory.requireCloudConsent(owner, conversationId, confirmed) }
    checkCloud()
    if (cloud) assertNoMemorySecrets(text)
    const profile = this.#memory.replyProfile(owner)
    const tariff = cloud ? currentTariff(route.id, Date.now()) : undefined
    if (cloud && !tariff) throw new CoreError('price_unknown')
    const outputLimit = input.handsFree ? VOICE_REPLY_MAX_TOKENS : replyProfiles[profile]
    const analysisMinimum = tariff ? maximumCost(tariff, 0, input.handsFree ? VOICE_REPLY_MIN_TOKENS : outputLimit) : 0
    if (analysisMinimum) this.#memory.billing.check(owner, analysisMinimum, Date.now(), group)
    if (explicitRate) this.#memory.billing.check(owner, explicitRate + analysisMinimum, Date.now(), group, 'search')
    transportSignal.throwIfAborted()

    const controller = new AbortController()
    const deadline = AbortSignal.timeout(this.#timeoutMs ?? 90_000)
    const signal = AbortSignal.any([controller.signal, transportSignal, deadline])
    const finish = Promise.withResolvers<void>()
    const active: ActiveTurn = { userId: owner, conversationId, turnId, controller, finished: finish.promise,
      research: true, cloudResearch: cloud, cloudMemory: cloud, memoryIds: [] }
    const progress = (stage: ResearchProgress) => { void emit({ type: 'research', stage, conversationId, turnId }) }
    const memoryAllowed = () => {
      const settings = this.#memory.persistent.policy(owner)
      return channelAllows(principal, 'memory') && !voiceSession && settings.enabled &&
        Boolean(this.#memory.find(owner, conversationId)?.memoryEnabled) && (!cloud || settings.cloudAllowed)
    }
    const stillAllowed = () => {
      const current = this.#memory.internetPolicy(owner)
      return current.mode === policy.mode && current.provider === policy.provider
    }
    const grants = new Set<ToolName>(['web.search', 'web.fetch', 'memory.search'])
    let searchOperation: { id: string; rate: number } | undefined
    const router = tools.router((query) => this.#memory.persistent.relevant(owner, query, cloud), () => {
      const rate = tools.rate(policy.provider)
      if (!rate) return
      if (!stillAllowed()) throw new CoreError('internet_consent')
      this.#memory.billing.check(owner, rate + analysisMinimum, Date.now(), group, 'search')
      const operation = randomUUID()
      this.#memory.reserveResearchCharge(owner, conversationId, turnId, operation, {
        model: braveChargeModel, tariffVersion: braveTariffVersion, maxNanos: rate, openedAt: Date.now(), group,
      })
      searchOperation = { id: operation, rate }
    })
    const authority = {
      grants, allowed: (tool: ToolName) => stillAllowed() && (tool !== 'memory.search' || memoryAllowed()),
      record: (tool: ToolName, outcome: Parameters<Memory['recordTool']>[4]) => {
        if (tool === 'web.search' && outcome === 'done' && searchOperation) {
          this.#memory.billing.finish(conversationId, searchOperation.id, { costNanos: searchOperation.rate })
          searchOperation = undefined
        }
        this.#memory.recordTool(owner, conversationId, turnId, tool, outcome)
      },
    }

    let output = ''
    let evidence: Evidence[] = []
    let succeeded = false
    let status: Exclude<TurnStatus, 'running'> = 'completed'
    let failure: TurnError | null = null
    let budget: BudgetLimit | undefined
    let settlement: Settlement | undefined
    let started = false
    let iterator: AsyncIterator<string> | undefined
    this.#active = active
    try {
      this.#memory.start(owner, conversationId, turnId, text, locale, persona.version, { isolated: true, voiceSession })
      started = true
      await emit({ type: 'started', conversationId, turnId, memoryIsolated: true, ...(voiceSession && { memorySpeech: true }) })
      const researchResult = await collectEvidence(research, policy.provider, router, authority, signal, progress, plan)
      evidence = researchResult.evidence
      budget = researchResult.budget
      signal.throwIfAborted()
      const records = memoryAllowed() ? await router.run('memory.search', { text }, authority, signal) : []
      active.memoryIds = records.map(({ id }) => id)
      if (records.length) this.#memory.requireMemoryAccess(owner, conversationId, records, cloud)
      progress('analyze')
      if (!cloud || !evidence.some(({ source, text: excerpt }) => source.read && Boolean(excerpt))) {
        output = localResearch(evidence, locale, researchResult.gaps && Boolean(plan?.comparison || plan?.official)) +
          (records.length && !cloud ? '\n\n' + localMemoryReply(records, locale) : '')
      } else {
        checkCloud()
        const messages: ModelRequest['messages'][number][] = [{ role: 'user', content: 'WEB_EVIDENCE\n' + researchData(evidence) }]
        if (records.length) messages.push({ role: 'user', content: 'MANSUR_MEMORY_DATA\n' + memoryData(records) })
        messages.push({ role: 'user', content: text })
        const request: ModelRequest = { messages, locale, signal, maxOutputTokens: outputLimit,
          instructions: [systemClock(), memoryInstructions, researchInstructions,
            researchResult.gaps && 'The evidence pass found gaps. State any uncovered part of the request explicitly.',
            input.handsFree && 'Use concise spoken language, without tables. Include the period and essential caveats.',
            locale === 'kk' ? 'Use Kazakh when language is ambiguous.' : 'Use Russian when language is ambiguous.'].filter(Boolean).join('\n') }
        const quote = await this.#quote(owner, route, request, group, input.handsFree === true)
        signal.throwIfAborted()
        checkCloud()
        if (records.length) this.#memory.requireMemoryAccess(owner, conversationId, records, true)
        if (!stillAllowed()) throw new CoreError('internet_consent')
        const charge = this.#memory.reserveResearchCharge(owner, conversationId, turnId, turnId, { ...quote.reservation, group })
        settlement = 'unconfirmed'
        let usage: Usage | undefined
        const publicText = new PublicReply()
        iterator = route.client.stream({ ...request, maxOutputTokens: quote.maxOutputTokens }, {
          clientRequestId: charge, onRequestId: (id) => this.#memory.billing.noteRequest(charge, id), onUsage: (value) => { usage = value },
        })[Symbol.asyncIterator]()
        try {
          for (;;) {
            const chunk = await withAbort(() => iterator!.next(), signal)
            signal.throwIfAborted()
            output += chunk.done ? publicText.finish() : publicText.push(chunk.value)
            if (output.length > RESPONSE_LIMIT) throw new ProviderError('response_limit')
            if (chunk.done) break
          }
          output = guardMemoryClaim(input.handsFree ? guardVoiceClaim(output, locale) : output, locale).replace(/\bhttps?:\/\/[^\s<>]+/giu, '')
            .replace(/\[(\d+)\]/gu, (marker, index: string) => evidence[Number(index) - 1]?.source.read ? marker : '')
          if (!output.trim()) throw new ProviderError('provider_incomplete')
        } catch (error) {
          if (error instanceof ProviderError && error.rejected) settlement = 'released'
          throw error
        } finally {
          const cost = usage && usageCost(quote.tariff, usage, quote.count, quote.maxOutputTokens)
          if (cost !== undefined) settlement = { costNanos: cost, usage }
        }
      }
      for (let offset = 0; offset < output.length; offset += STREAM_CHUNK) {
        signal.throwIfAborted()
        const drained = emit({ type: 'delta', conversationId, turnId, delta: output.slice(offset, offset + STREAM_CHUNK) })
        if (drained) await withAbort(() => drained, signal)
      }
      succeeded = true
    } catch (error) {
      if (!started) throw error
      output = ''
      status = controller.signal.aborted || transportSignal.aborted ? 'cancelled' : 'failed'
      if (status === 'failed') {
        budget = error instanceof CoreError ? error.budget : undefined
        const code = error instanceof CoreError || error instanceof ProviderError ? error.code : undefined
        failure = deadline.aborted || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout' :
          code === 'budget_limit' || code === 'price_unknown' || code === 'internet_target' || code === 'internet_consent' ? code :
            error instanceof ProviderError ? error.code : 'internet_unavailable'
      }
    } finally {
      controller.abort()
      if (iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
      try {
        if (searchOperation) this.#memory.billing.finish(conversationId, searchOperation.id, 'unconfirmed')
        if (started) this.#memory.finish(conversationId, turnId, output, status, failure, settlement,
          succeeded ? sourceOnly(evidence) : undefined)
      } finally {
        this.#active = undefined
        finish.resolve()
      }
    }
    await emit({ type: 'finished', conversationId, turnId, status, error: failure,
      ...(budget && { budget }), ...(succeeded && evidence.length && { researchSources: sourceOnly(evidence) }) })
  }

  async run(
    principal: Principal,
    input: TurnInput,
    transportSignal: AbortSignal,
    emit: (event: TurnEvent) => void | Promise<void>,
  ) {
    check(principal, 'turn:start')
    if (principal.channel !== 'local-web') transportSignal = AbortSignal.any([transportSignal, principal.signal])
    const { conversationId, turnId, locale, continuedFrom, voiceSession } = input
    if ((input.handsFree || input.voiceTiming !== undefined) && !voiceSession) throw new CoreError('invalid_request')
    const text = continuedFrom ? continuationText[locale] : input.text
    const conversation = this.#memory.find(principal.userId, conversationId)
    if (!conversation) throw new CoreError('not_found')
    if (this.#memory.getTurn(conversationId, turnId)) throw new CoreError('conflict')
    if (this.#active || this.agents.isUsing(principal.userId, conversationId)) throw new CoreError('busy')
    const question = continuedFrom ? undefined : memoryQuestion(text)
    const memoryCommand = continuedFrom ? undefined : parseMemoryCommand(text)
    if (!question && !input.handsFree && memoryCommand) throw new CoreError('memory_command')
    const canResearch = !continuedFrom && !input.memoryReview && !question && !memoryCommand
    if (input.research && (!canResearch || input.handsFree)) throw new CoreError('invalid_request')
    if (canResearch && !input.research && !input.direct) {
      transportSignal.throwIfAborted()
      const registryReply = this.academy.dialogue(principal, text, locale) ?? this.factory.dialogue(principal, text, locale)
      if (registryReply) {
        assertNoMemorySecrets(text)
        this.#memory.start(principal.userId, conversationId, turnId, text, locale, persona.version, { isolated: true, voiceSession })
        this.#memory.finish(conversationId, turnId, registryReply, 'completed', null)
        await emit({ type: 'started', conversationId, turnId, memoryIsolated: true, ...(voiceSession && { memorySpeech: true }) })
        await emit({ type: 'delta', conversationId, turnId, delta: registryReply })
        await emit({ type: 'finished', conversationId, turnId, status: 'completed', error: null })
        return
      }
      const draft = scheduleDraft(text)
      if (draft) {
        assertNoMemorySecrets(text)
        this.#memory.proposeScheduleTurn(principal.userId, conversationId, turnId, text, locale, draft, voiceSession)
        await emit({ type: 'started', conversationId, turnId, memoryIsolated: true, scheduleDraft: draft })
        await emit({ type: 'finished', conversationId, turnId, status: 'completed', error: null })
        return
      }
      const route = this.agents.routeDialogue(principal, { id: turnId, conversation: conversationId, goal: text, locale,
        voiceSession, cloudConsent: !input.handsFree && input.cloudConsent })
      if (route) {
        await emit({ type: 'started', conversationId, turnId, memoryIsolated: true, ...route })
        await emit({ type: 'finished', conversationId, turnId, status: 'completed', error: null })
        return
      }
    }
    if (input.research && !channelAllows(principal, 'internet')) throw new CoreError('internet_consent')
    const internetMode = this.#internet && canResearch && channelAllows(principal, 'internet') ? this.#memory.internetPolicy(principal.userId).mode : 'off'
    const plan = internetMode !== 'off' ? publicResearchPlan(text, input.research?.language ?? researchLanguage(text, locale)) : undefined
    const first = plan?.queries[0]
    const research = input.research ?? (internetMode === 'auto' && first ? { kind: 'search', confirmed: false, ...first } as const : undefined)
    if (research) {
      if (conversation.model !== MOCK_MODEL && !channelAllows(principal, 'cloud')) throw new CoreError('cloud_consent')
      const selected = research.kind === 'fetch' ? undefined : first?.target === research.target ? plan :
        reviewedResearchPlan(research.target, research.language, text)
      return this.#runResearch(principal, conversation.model, input, research, selected, transportSignal, emit)
    }
    const memoryPolicy = this.#memory.persistent.policy(principal.userId)
    const memoryEnabled = channelAllows(principal, 'memory') && conversation.memoryEnabled && memoryPolicy.enabled && !continuedFrom
    const matches = question && memoryEnabled ? this.#memory.persistent.recall(principal.userId, question) : []
    const confirmed = !input.handsFree && input.cloudConsent === true
    let model = question ? MOCK_MODEL : conversation.model
    if (question && !question.previous && conversation.model !== MOCK_MODEL && memoryPolicy.cloudAllowed &&
      matches.length > 0 && matches.length <= 3 && matches.every(({ cloudAllowed }) => cloudAllowed) &&
      (!question.concept || matches.length === 1) && this.#router.get(conversation.model)?.client) {
      try {
        this.#memory.requireCloudConsent(principal.userId, conversationId, confirmed)
        model = conversation.model
      } catch (error) {
        if (!(error instanceof CoreError) || error.code !== 'cloud_consent') throw error
      }
    }
    const route = this.#route(model)
    if (route.provider !== 'mock' && !channelAllows(principal, 'cloud')) throw new CoreError('cloud_consent')
    if (!question && route.provider !== 'mock') this.#memory.requireCloudConsent(principal.userId, conversationId, confirmed)
    if (input.memoryReview && route.provider !== 'mock') assertNoMemorySecrets(text)
    transportSignal.throwIfAborted()

    if (continuedFrom) {
      if (route.provider === 'mock') throw new CoreError('continuation_unavailable')
      this.#memory.requireContinuation(conversationId, continuedFrom)
    }
    if (voiceSession) this.#memory.requireVoiceSession(principal.userId, conversationId, voiceSession)
    const context = buildContext(question ? [] : this.#memory.context(conversationId), text, Boolean(continuedFrom))
    const cloud = route.provider !== 'mock'
    const records = !memoryEnabled ? [] : question ? matches
      : !cloud || memoryPolicy.cloudAllowed ? this.#memory.persistent.relevant(principal.userId, text, cloud) : []
    if (records.length && cloud) context.messages.splice(-1, 0, { role: 'user', content: 'MANSUR_MEMORY_DATA\n' + memoryData(records) })
    const localAnswer = question && !cloud ? answerMemory(question, records, locale, memoryEnabled,
      question.previous && memoryEnabled ? this.#memory.list(principal.userId).conversations
        .filter(({ id }) => id !== conversationId).slice(0, 3).map(({ title }) => title) : []) : undefined
    const capture = memoryEnabled && !question && !parseMemoryCommand(text)
    const nominate = capture && cloud && (input.memoryReview || /[\p{L}\p{N}]+[^\p{L}\p{N}]+[\p{L}\p{N}]+/u.test(text))
    const isolated = Boolean(question || records.length)
    const profile = this.#memory.replyProfile(principal.userId)
    const controller = new AbortController()
    const finish = Promise.withResolvers<void>()
    this.#active = { userId: principal.userId, conversationId, turnId, controller, finished: finish.promise, memoryIds: records.map(({ id }) => id), cloudMemory: cloud && records.length > 0 }
    const deadline = AbortSignal.timeout(this.#timeoutMs ?? (route.provider === 'mock' ? 60_000 : replyTimeout[profile]))
    const signal = AbortSignal.any([controller.signal, transportSignal, deadline])
    const voice = this.#memory.voiceSettings(principal.userId)
    const available = this.#voiceAvailability?.()
    const sttAvailable = { mock: true, openai: available?.openai, azure: available?.azureStt, elevenlabs: available?.elevenStt }
    const ttsAvailable = { mock: true, azure: available?.azure, elevenlabs: available?.elevenTts }
    const mode = voiceSession ? input.handsFree ? 'hands-free' : 'voice' : 'text'
    const system = { model: conversation.model, mode,
      stt: voice.enabled && sttConsent(voice) && sttAvailable[voice.stt] ? voice.stt : 'unavailable',
      tts: voice.enabled && ttsConsent(voice) && ttsAvailable[voice.tts] ? voice.tts : 'unavailable',
      voice: voiceSession ? { language: voice.language, sensitivity: voice.sensitivity,
        autoGain: voice.autoGain, noiseSuppression: voice.noiseSuppression, timing: readVoiceTiming(input.voiceTiming) } : undefined,
    } as const
    const instructions = [persona.instructions(locale, system), (!input.handsFree || records.length > 0) && memoryInstructions, nominate && extractionInstructions, context.instructions].filter(Boolean).join('\n\n')
    const request: ModelRequest = { messages: context.messages, locale, instructions, signal, maxOutputTokens: input.handsFree ? VOICE_REPLY_MAX_TOKENS : replyProfiles[profile] }
    let output = ''
    const publicText = new PublicReply()
    const inspectMemoryReply = input.memoryReview || records.length > 0 || memoryMutationQuery.test(text) ||
      (nominate && /(?:^|[\s,.])(?:я|мой|моя|мне|мен|менің)(?=\s)/iu.test(text))
    const bufferReply = input.handsFree || inspectMemoryReply
    const guardReply = (reply: string) => {
      const voiced = input.handsFree ? guardVoiceClaim(reply, locale) : reply
      return inspectMemoryReply ? guardMemoryClaim(voiced, locale) : voiced
    }
    let pendingOutput = ''
    let lastCheckpoint = Date.now()
    let status: Exclude<TurnStatus, 'running'> = 'completed'
    let failure: TurnError | null = null
    let iterator: AsyncIterator<string> | undefined
    let started = false
    let memoryActivity: MemoryActivity | undefined
    let usage: Usage | undefined
    let settlement: Settlement | undefined
    try {
      const quote = route.provider === 'mock' ? undefined : await this.#quote(principal.userId, route, request, voiceSession, input.handsFree === true)
      signal.throwIfAborted()
      const chargeId = this.#memory.start(principal.userId, conversationId, turnId, text, locale, persona.version, {
        reservation: quote?.reservation, confirmed, continuedFrom, voiceSession, records, isolated,
      })
      started = true
      if (quote) settlement = 'released'
      try {
        emit({ type: 'started', conversationId, turnId, ...(isolated && { memoryIsolated: true }),
          ...(voiceSession && this.#memory.canSpeakMemory(principal.userId, records) && { memorySpeech: true }) })
        signal.throwIfAborted()
        if (quote) settlement = 'unconfirmed'
        const generation = quote ? { ...request, maxOutputTokens: quote.maxOutputTokens } : request
        const stream = (localAnswer || !cloud && records.length
          ? (async function* () { yield localAnswer ?? localMemoryReply(records, locale) })()
          : route.client.stream(generation, chargeId ? {
            clientRequestId: chargeId,
            onRequestId: (id) => this.#memory.billing.noteRequest(chargeId, id),
            onUsage: (reported) => { usage = reported },
          } : undefined))[Symbol.asyncIterator]()
        iterator = stream
        for (;;) {
          const chunk = await withAbort(() => stream.next(), signal)
          signal.throwIfAborted()
          const safeText = chunk.done ? publicText.finish() : publicText.push(chunk.value)
          if (!safeText) {
            if (chunk.done) break
            continue
          }
          // Check operational claims across provider chunk boundaries.
          if (bufferReply) {
            const space = RESPONSE_LIMIT - pendingOutput.length
            pendingOutput += safeText.slice(0, space)
            if (safeText.length > space) throw new ProviderError('response_limit')
            if (chunk.done) break
            continue
          }
          const available = RESPONSE_LIMIT - output.length
          const visible = safeText.slice(0, available)
          for (let offset = 0; offset < visible.length; offset += STREAM_CHUNK) {
            const delta = visible.slice(offset, offset + STREAM_CHUNK)
            output += delta
            const drained = emit({ type: 'delta', conversationId, turnId, delta })
            if (drained) await withAbort(() => drained, signal)
            signal.throwIfAborted()
          }
          const now = Date.now()
          if (now - lastCheckpoint >= CHECKPOINT_INTERVAL) {
            this.#memory.checkpoint(conversationId, turnId, output)
            lastCheckpoint = now
          }
          if (visible.length < safeText.length) throw new ProviderError('response_limit')
          if (chunk.done) break
        }
        if (bufferReply) {
          output = guardReply(pendingOutput)
          if (output.trim()) {
            for (let offset = 0; offset < output.length; offset += STREAM_CHUNK) {
              const drained = emit({ type: 'delta', conversationId, turnId, delta: output.slice(offset, offset + STREAM_CHUNK) })
              if (drained) await withAbort(() => drained, signal)
              signal.throwIfAborted()
            }
          }
        }
        if (!output.trim()) throw new ProviderError('provider_incomplete')
        if (quote) this.#cloud = 'available'
      } catch (error) {
        if (bufferReply && !output) output = guardReply(pendingOutput + publicText.finish()).slice(0, RESPONSE_LIMIT)
        if (quote && error instanceof ProviderError && error.rejected) settlement = 'released'
        if (controller.signal.aborted) {
          status = 'cancelled'
        } else {
          status = 'failed'
          failure = transportSignal.aborted ? 'provider_connection' : deadline.aborted ? 'timeout'
            : error instanceof ProviderError ? error.code : 'provider_unavailable'
          if (quote) this.#cloud = failure === 'output_token_limit' || failure === 'provider_filtered'
            || failure === 'provider_message_limit' || failure === 'provider_incomplete' ? 'available' : 'error'
        }
      } finally {
        if (quote && usage) {
          const costNanos = usageCost(quote.tariff, usage, quote.count, quote.maxOutputTokens)
          if (costNanos !== undefined) settlement = { costNanos, usage }
        }
      }
    } catch (error) {
      if (deadline.aborted && !(error instanceof CoreError)) throw new CoreError('timeout')
      throw error
    } finally {
      controller.abort()
      if (iterator?.return) void Promise.resolve().then(() => iterator?.return?.()).catch(() => {})
      try {
        if (started) this.#memory.finish(conversationId, turnId, output, status, failure, settlement)
        if (started && status === 'completed' && capture && !transportSignal.aborted) {
          const extracted = memoryCandidates(text, nominate ? publicText.memoryEvidence : '', locale)
          if (extracted.length) memoryActivity = this.#memory.persistent.capture(principal.userId, extracted,
            { kind: 'conversation', conversationId, turnId }, input.memoryReview === true)
        }
      } finally {
        this.#active = undefined
        finish.resolve()
      }
    }
    emit({ type: 'finished', conversationId, turnId, status, error: failure, ...(memoryActivity && (memoryActivity.saved || memoryActivity.proposed) ? { memoryActivity } : {}) })
  }
}
