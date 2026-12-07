import { randomUUID } from 'node:crypto'
import { agentRoles, agentVersions } from '../../shared/agents.ts'
import type { ScheduleConfig } from '../../shared/autonomy.ts'
import { MOCK_MODEL, MAX_BUDGET_CENTS } from '../../shared/protocol.ts'
import { permits, type Principal } from '../access.ts'
import { taskId, readAgentRequest } from '../agents/request.ts'
import type { MasterAgent } from '../agents/service.ts'
import { CoreError } from '../errors.ts'
import type { InternetTools } from '../internet/tools.ts'
import { publicTarget } from '../internet/transport.ts'
import type { Memory } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import { advance, day, minute, wallTime } from './calendar.ts'
import type { AutonomyStore, ScheduleGrant } from './store.ts'

const principal: Principal = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' }
type Saved = NonNullable<ReturnType<AutonomyStore['schedule']>>
const failures = ['budget_limit', 'backup_finance', 'forbidden', 'cloud_consent', 'cloud_disabled', 'internet_consent', 'internet_off', 'price_unknown', 'conflict', 'not_found']

export class Autonomy {
  readonly #memory: Memory
  readonly #agents: MasterAgent
  readonly #tools?: InternetTools
  readonly #now: () => number
  #timer?: ReturnType<typeof setInterval>
  readonly #accountabilityTick?: (owner: string, now: number, zone: string, halted: boolean) => void

  constructor(memory: Memory, agents: MasterAgent, tools?: InternetTools, now = Date.now,
    accountabilityTick?: (owner: string, now: number, zone: string, halted: boolean) => void) {
    this.#memory = memory
    this.#agents = agents
    this.#tools = tools
    this.#now = now
    this.#accountabilityTick = accountabilityTick
  }

  get #store() { return this.#memory.autonomy }
  get #zone() { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }

  #owner(user: Principal, write = false) {
    if (!permits(user, write ? 'agents:manage' : 'agents:read')) throw new CoreError('forbidden')
    return user.userId
  }

  view(user: Principal) {
    const owner = this.#owner(user)
    const agents = this.#agents.view(user)
    return { ...this.#store.view(owner), halted: agents.halted, models: agents.models,
      zone: this.#zone, now: this.#now(), internet: this.#memory.internetPolicy(owner) }
  }

  detail(user: Principal, id: string) {
    const owner = this.#owner(user)
    const run = this.#store.detail(owner, id)
    if (!run) throw new CoreError('not_found')
    return { run, task: run.task ? this.#agents.detail(user, run.task) : undefined }
  }

  #validate(owner: string, config: ScheduleConfig, grant: ScheduleGrant) {
    if (!this.#memory.find(owner, config.conversation)) throw new CoreError('not_found')
    if (!agentRoles.every((role) => grant.roles[role]?.version === agentVersions[role] &&
      this.#memory.agents.allowed(owner, role, grant.roles[role].revision))) throw new CoreError('forbidden')
    if (config.cloud) this.#memory.requireCloudConsent(owner, config.conversation, false)
    if (config.sources.length || config.publicQuery) {
      const current = this.#memory.internetPolicy(owner)
      if (current.mode === 'off') throw new CoreError('internet_off')
      if (!this.#tools || current.mode !== grant.internet?.mode || current.provider !== grant.internet.provider) throw new CoreError('internet_consent')
    }
  }

  #grant(owner: string, config: ScheduleConfig): ScheduleGrant {
    const roles = Object.fromEntries(agentRoles.map((role) => [role,
      { version: agentVersions[role], revision: this.#memory.agents.generation(owner, role) }])) as ScheduleGrant['roles']
    const grant = { roles, internet: config.publicQuery || config.sources.length ? this.#memory.internetPolicy(owner) : undefined }
    this.#validate(owner, config, grant)
    return grant
  }

  save(user: Principal, input: Record<string, unknown>) {
    const owner = this.#owner(user, true)
    const { id, revision, recurrence, intervalMinutes, priority, sources, condition, totalCents, firstLocal, expiresLocal } = input
    const { confirmed, confirmCloud, confirmInternet, confirmPaid } = input
    if (confirmed !== true || (id !== undefined && (!taskId(id) || !Number.isSafeInteger(revision))) ||
      (recurrence !== 'once' && recurrence !== 'daily' && recurrence !== 'weekly' && recurrence !== 'interval') ||
      (priority !== 0 && priority !== 1 && priority !== 2) || (recurrence === 'interval' &&
        (typeof intervalMinutes !== 'number' || !Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 1440)) ||
      !Array.isArray(sources) || sources.length > 3 || !sources.every((url) => typeof url === 'string' && url.length <= 1000) ||
      typeof condition !== 'string' || condition.length > 160 || (condition.trim() && !sources.length) ||
      typeof totalCents !== 'number' || !Number.isInteger(totalCents) || totalCents < 0 || totalCents > MAX_BUDGET_CENTS) throw new CoreError('invalid_request')
    const now = this.#now()
    const first = wallTime(firstLocal)
    const expires = wallTime(expiresLocal) + minute - 1
    if (first < now || expires < first || expires - now > 366 * day) throw new CoreError('invalid_request')
    const request = readAgentRequest({ ...input, id: id ?? randomUUID(), memory: false, adaptive: undefined, roleBudgets: undefined })
    const cloud = Object.values(request.models).some((model) => model !== MOCK_MODEL)
    const network = !!(request.publicQuery || sources.length)
    if (sources.length && request.publicQuery) throw new CoreError('invalid_request')
    if (cloud !== request.cloud || (cloud && confirmCloud !== true)) throw new CoreError('cloud_consent')
    if (network && (confirmInternet !== true || !this.#tools)) throw new CoreError('internet_consent')
    if (request.budgetCents > totalCents || request.budgetCents > this.#memory.billing.report(owner).limits.requestCents) throw new CoreError('budget_limit')
    const policy = this.#memory.internetPolicy(owner)
    const paid = cloud || !!request.publicQuery && policy.provider === 'brave'
    if (user.channel !== 'local-web' && (network || paid || request.budgetCents || totalCents)) throw new CoreError('forbidden')
    if (paid && (confirmPaid !== true || !request.budgetCents || !totalCents)) throw new CoreError('budget_limit')
    const models = this.#agents.view(user).models
    if (Object.values(request.models).some((model) => !models.some((entry) => entry.id === model && entry.available))) throw new CoreError('model_not_allowed')
    assertNoMemorySecrets(request.goal)
    assertNoMemorySecrets(condition)
    if (request.publicQuery) this.#tools!.validate({ kind: 'search', language: request.locale, target: request.publicQuery, confirmed: true })
    const targets = [...new Set(sources.map((value: string) => {
      this.#tools!.validate({ kind: 'fetch', language: request.locale, target: value, confirmed: true })
      const url = publicTarget(value)
      if (url.search || url.hash || url.protocol !== 'https:') throw new CoreError('internet_target')
      return url.href
    }))]
    const config: ScheduleConfig = { goal: request.goal, locale: request.locale, conversation: request.conversation,
      firstLocal: String(firstLocal), expiresLocal: String(expiresLocal), recurrence, intervalMinutes: recurrence === 'interval' ? Number(intervalMinutes) : 0,
      models: request.models, cloud, budgetCents: request.budgetCents, totalCents, priority, publicQuery: request.publicQuery,
      sources: targets, condition: condition.trim() }
    this.#store.save(owner, request.id, config, this.#grant(owner, config), first, expires, this.#zone, now, revision as number | undefined)
    return this.view(user)
  }

  control(user: Principal, values: Record<string, unknown>) {
    const owner = this.#owner(user, true)
    const { action, id } = values
    if (action === 'read') {
      this.#store.readNotices(owner)
      return this.view(user)
    }
    if (!taskId(id) || values.confirmed !== true) throw new CoreError('invalid_request')
    if (action === 'cancel') {
      const run = this.#store.detail(owner, id)
      if (!run) throw new CoreError('not_found')
      if (run.state === 'running' && run.task) this.#agents.control(user, { action: 'cancel', id })
    } else if (action === 'pause' || action === 'delete') {
      this.#store.disable(owner, id, action === 'pause' ? 'paused' : 'deleted', this.#now())
      const run = this.#store.running(owner).find(({ schedule }) => schedule === id)
      if (run && this.#memory.agents.row(owner, run.id)) this.#agents.control(user, { action: 'cancel', id: run.id })
    } else {
      throw new CoreError('invalid_request')
    }
    return this.view(user)
  }

  start() {
    if (this.#timer) return
    this.tick(true)
    this.#timer = setInterval(() => {
      try { this.tick() } catch { console.error('[mansur] autonomy_storage_error') }
    }, 1000)
    this.#timer.unref()
  }

  stop() { clearInterval(this.#timer); this.#timer = undefined }

  #live(owner: string, config: Saved, revision: number, now: number) {
    const current = this.#store.schedule(owner, config.id)
    if (current?.state !== 'active' || current.revision !== revision || current.zone !== this.#zone ||
      current.expiresAt < now) throw new CoreError('forbidden')
    this.#validate(owner, current, current.grant)
  }

  finalize(startup = false) {
    const now = this.#now()
    const owner = principal.userId
    for (const run of this.#store.running(owner)) {
      const task = this.#memory.agents.detail(owner, run.id)
      if (task?.state === 'running' && !startup) continue
      const held = this.#memory.agents.cost(owner, run.id).held > 0
      const config = startup && task?.state === 'interrupted' ? this.#store.schedule(owner, run.schedule) : undefined
      const recovered = config && task && this.#agents.recoverScheduledReport(owner, task, config.locale)
      const state = recovered ? 'completed' : task?.state === 'running' || !task ? 'interrupted' : task.state
      const evidence = task?.operations.some(({ kind }) => kind === 'web.fetch') ? task.evidence : undefined
      this.#store.conclude(owner, run, now, state, task?.error ?? (held ? 'backup_finance' : undefined),
        evidence, held || Boolean(task?.error && failures.includes(task.error)))
    }
  }

  tick(startup = false) {
    const owner = principal.userId
    const now = this.#now()
    this.finalize(startup)
    const halted = this.#memory.agents.halted(owner)
    this.#store.due(owner, now, this.#zone, startup || halted)
    this.#accountabilityTick?.(owner, now, this.#zone, halted)
    if (startup || halted) return
    const active = this.#store.running(owner)[0]
    if (active) {
      const config = this.#store.schedule(owner, active.schedule)
      try { if (config) this.#live(owner, config, active.revision, now) }
      catch { this.#agents.control(principal, { action: 'cancel', id: active.id }) }
      return
    }
    const run = this.#store.claim(owner)
    if (!run) return
    const config = this.#store.schedule(owner, run.schedule)
    if (!config) {
      this.#store.conclude(owner, run, now, 'blocked', 'not_found')
      return
    }
    try {
      this.#live(owner, config, run.revision, now)
      if (this.#store.cost(owner, config.id).held) throw new CoreError('backup_finance')
      this.#agents.start(principal, { ...config, id: run.id, memory: false }, undefined, {
        sources: config.sources,
        check: () => this.#live(owner, config, run.revision, this.#now()),
        budget: (amount, stage) => this.#store.check(owner, config.id, config.totalCents, amount, stage),
      })
    } catch (error) {
      const code = error instanceof CoreError ? error.code : 'server_error'
      if (code === 'busy') this.#store.requeue(run.id)
      else this.#store.conclude(owner, run, now, 'blocked', code, undefined, true)
    }
  }

  resume(user: Principal, input: Record<string, unknown>) {
    const owner = this.#owner(user, true)
    const schedule = typeof input.id === 'string' ? this.#store.schedule(owner, input.id) : undefined
    if (!schedule || schedule.state !== 'paused') throw new CoreError('not_found')
    const now = this.#now()
    const next = schedule.nextAt === null || schedule.zone !== this.#zone ? null :
      schedule.nextAt >= now ? schedule.nextAt : advance(schedule, schedule.nextAt, now).nextAt
    if (next === null) throw new CoreError('invalid_request')
    // Keep the original wall time for subsequent DST transitions.
    if (input.confirmed !== true || input.revision !== schedule.revision) throw new CoreError('conflict')
    const { id, revision, state: _state, nextAt: _nextAt, grant: _grant, zone, problem: _problem, expiresAt, ...config } = schedule
    const grant = this.#grant(owner, config)
    if (user.channel !== 'local-web' && (config.cloud || grant.internet || config.budgetCents || config.totalCents)) throw new CoreError('forbidden')
    if ((config.cloud && input.confirmCloud !== true) || (grant.internet && input.confirmInternet !== true) ||
      ((config.cloud || (config.publicQuery && grant.internet?.provider === 'brave')) && input.confirmPaid !== true)) throw new CoreError('forbidden')
    this.#store.save(owner, id, config, grant, next, expiresAt, zone, now, revision)
    return this.view(user)
  }
}
