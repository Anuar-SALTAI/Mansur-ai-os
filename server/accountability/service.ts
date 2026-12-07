import { randomUUID } from 'node:crypto'
import type { AccountabilityView, AgentMetrics, Issue, Proposal, Report, ReportCadence, ReportPreferences } from '../../shared/accountability.ts'
import type { AcademyProgram } from '../../shared/academy.ts'
import type { FactoryPassport } from '../../shared/factory.ts'
import { permits, type Principal } from '../access.ts'
import { endOfDay, readLocale, readProgram, uuid } from '../academy/validation.ts'
import type { AgentAcademy } from '../academy/service.ts'
import type { AgentFactory } from '../factory/service.ts'
import { CoreError } from '../errors.ts'
import { exact, safeText } from '../factory/passport.ts'
import type { Memory } from '../memory.ts'
import { type Workflow, workflows } from './store.ts'
import { counts, modelMetrics, quality, reviewTotals } from './observations.ts'

const period = 30*86_400_000
const workflowNotes: Record<Workflow, string> = {
  standard:'',
  evidence:'For each substantive conclusion use its supporting recorded evidence. Flag unverifiable claims as gaps.',
  uncertainty:'Separate confirmed findings, disagreement and missing data. Express uncertainty explicitly in the final answer.',
  arithmetic:'Independently check the operands, units and periods. Flag a numerical conclusion without reproducible inputs.',
}
const instructionNotes: Partial<Record<Issue,string>> = {
  criterion_failed:'Before delivering the result, verify each required criterion against the approved input and identify missing evidence.',
  task_failed:'Check that the required fields are present, that the answer uses the expected format, and that any uncertainty is explicit.',
  unsupported_result:workflowNotes.evidence,
  incorrect_calculation:workflowNotes.arithmetic,
}
const curriculumNotes: Partial<Record<Issue,string>> = {
  criterion_failed:'Разобрать критерии предыдущего задания по отдельности и повторить проверку на новом примере.',
  unsupported_result:'На новом примере отделить выводы со свидетельствами от вопросов, требующих дополнительных данных.',
  incorrect_calculation:'Проверить исходные значения, единицы и расчёт на новом числовом примере.',
}
export function workflowGuidance(profile: Workflow) { return workflowNotes[profile] }

function localPeriod(now: number, cadence: ReportCadence, hour: number, weekday: number) {
  const end = new Date(now)
  end.setHours(hour,0,0,0)
  if (end.getTime()>now) end.setDate(end.getDate()-1)
  if (cadence==='weekly') end.setDate(end.getDate() - (end.getDay()-weekday+7)%7)
  const due = end.getTime()
  end.setHours(0,0,0,0)
  const start = new Date(end)
  start.setDate(start.getDate()-(cadence==='daily' ? 1 : 7))
  return { due,from:start.getTime(),to:end.getTime() }
}
const permitted = new Set(['verify','approve','apply','reject','rollback'])
const readZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export class Accountability {
  readonly #memory: Memory
  readonly #factory: AgentFactory
  readonly #academy: AgentAcademy
  readonly #now: () => number
  #nextScan = 0

  constructor(memory: Memory, factory: AgentFactory, academy: AgentAcademy, now = Date.now) {
    this.#memory = memory
    this.#factory = factory
    this.#academy = academy
    this.#now = now
  }

  #owner(user: Principal) {
    if (user.channel!=='local-web' || !permits(user,'agents:manage')) throw new CoreError('forbidden')
    return user.userId
  }

  tick(owner: string, now: number, zone: string, halted: boolean) {
    this.#scan(owner,now)
    if (halted) return
    const schedule = this.#memory.accountability.schedule(owner,zone)
    if (schedule.zone!==zone) return
    for (const cadence of ['daily','weekly'] as const) {
      if (!schedule[cadence]) continue
      const { due,from,to } = localPeriod(now,cadence,schedule.hour,schedule.weekday)
      if (due<schedule.configured || this.#memory.accountability.exists(owner,cadence,to,zone)) continue
      const { charges,review,blocks } = this.#memory.accountability.metrics(owner,from,to)
      const observed = this.#memory.accountability.reportTotals(owner,from,to)
      const summary: Report['summary'] = { ...observed,spent:0,held:0,reviewed:0,incidents:0,critical:0,proposals:0,blockedAttempts:0 }
      for (const row of charges) { summary.spent += row.spent; summary.held += row.held }
      for (const row of review) summary.reviewed += row.checks
      for (const row of blocks) summary.blockedAttempts += row.amount
      const facts = this.#memory.accountability.reportFacts(owner,from,to)
      this.#memory.accountability.report(owner,{ id:randomUUID(),cadence,from,to,at:now,zone,summary:{...summary,...facts} },
        schedule.locale,schedule.device)
    }
  }

  #scan(owner: string, now: number) {
    if (now < this.#nextScan) return
    const store = this.#memory.accountability
    store.collect(owner,now-period)
    for (const observed of store.repeated(owner,now-period)) {
      const { subject,issue } = observed
      const row = this.#memory.factory.agents(owner).find(({id})=>id===subject)
      if (!row || row.state==='retired' || observed.version && observed.version!==row.version) continue
      const evidence = store.evidence(owner,subject,observed.version,issue,now-period)
      const base = { subject,version:row.version,issue,evidence }
      const passport = JSON.parse(row.passport) as FactoryPassport
      if (!row.builtin && issue==='security_violation') {
        store.propose(owner,{ ...base,kind:'retrain' },now)
      } else if (row.builtin) {
        if (row.builtin!=='reviewer') continue
        const profile: Workflow | undefined = issue==='unsupported_result' ? 'uncertainty' : issue==='incorrect_calculation' ? 'arithmetic' :
          issue==='task_failed' ? 'evidence' : undefined
        const current = store.workflow(owner)
        if (profile && current.profile!==profile) store.propose(owner,
          { ...base,kind:'workflow',before:JSON.stringify(current),after:profile },now)
      } else {
        const lesson = curriculumNotes[issue]
        const programme = this.#memory.academy.activeProgram(owner,subject,row.version)
        if (lesson && programme && programme.criteria.length<10 && !programme.criteria.includes(lesson)) {
          store.propose(owner,{ ...base,kind:'curriculum',before:programme.id,after:lesson },now)
        }
        const note = instructionNotes[issue]
        if (note && !passport.instructions.includes(note) && passport.instructions.length+note.length+1<=1600) {
          store.propose(owner,{ ...base,kind:'instructions',before:passport.instructions,after:passport.instructions+'\n'+note },now)
        }
      }
    }
    this.#nextScan = now+5000
  }

  view(user: Principal): AccountabilityView {
    const owner = this.#owner(user)
    const now = this.#now(), from = now-period, zone = readZone()
    this.#scan(owner,now)
    const store = this.#memory.accountability
    const signals = this.#memory.accountability
    const observed = signals.metrics(owner,from,now+1)
    const issues = store.issueCounts(owner,from,now+1)
    const live = signals.live(owner)
    const overview = this.#factory.overview(user)
    const agents: AgentMetrics[] = overview.agents.map((card)=>{
      const active = live.find(({subject})=>subject===card.id)
      const countsRow = observed.grouped.find(({subject})=>subject===card.id)
      const review = observed.review.find(({subject})=>subject===card.id)
      const models = modelMetrics(card.id,observed)
      const cost = models.reduce((sum, row)=>({ spent:sum.spent+row.spent,held:sum.held+row.held }),{spent:0,held:0})
      const restricted = store.held(owner,card.id)
      return { ...card,cost,office: overview.halted || restricted || ['paused','isolated','retired'].includes(card.state)
        ? 'stopped' : signals.phase(active?.phase),totals:counts(countsRow),quality:quality(countsRow),
        review:review ? {checks:review.checks,technical:review.technical,accepted:review.accepted,rejected:review.rejected,insufficient:review.insufficient} : reviewTotals(),
        blockedAttempts:observed.blocks.find(({subject})=>subject===card.id)?.amount ?? 0,
        models,restricted,errors:Object.fromEntries(issues.filter(({subject})=>subject===card.id).map(({issue,amount})=>[issue,amount])) }
    })
    const { device: _device,configured: _configured,...schedule } = store.schedule(owner,zone)
    return { from,to:now,agents,incidents:store.incidents(owner,from),proposals:store.proposals(owner).map((item)=>({
      ...item,comparison:item.appliedAt && item.appliedVersion ? signals.compare(owner,item) : undefined,
    })),decisions:store.decisions(owner),office:signals.events(owner),reports:store.reports(owner),schedule,halted:overview.halted }
  }

  manage(user: Principal, body: Record<string, unknown>) {
    const owner = this.#owner(user)
    if (body.confirmed!==true) throw new CoreError('invalid_request')
    const store = this.#memory.accountability
    const now = this.#now()
    if (body.action==='schedule') {
      this.#configure(owner,body,now)
      return this.view(user)
    }
    exact(body,['action','id','confirmed'])
    const id = uuid(body.id)
    if (body.action==='resolve') {
      store.resolve(owner,id,now)
      return this.view(user)
    }
    if (typeof body.action!=='string' || !permitted.has(body.action)) throw new CoreError('invalid_request')
    const action = body.action as 'verify'|'approve'|'apply'|'reject'|'rollback'
    const changed = store.atomic(()=>{
      const proposal = store.proposal(owner,id)
      let version: string|null = null
      switch (action) {
        case 'verify':
          if (proposal.state!=='proposed') throw new CoreError('conflict')
          this.#verify(owner,proposal)
          store.move(owner,proposal,'verified',null,now)
          break
        case 'approve':
          if (proposal.state!=='verified') throw new CoreError('conflict')
          this.#verify(owner,proposal)
          store.move(owner,proposal,'approved',null,now)
          break
        case 'apply':
          if (proposal.state!=='approved') throw new CoreError('conflict')
          this.#verify(owner,proposal)
          version = this.#change(owner,proposal,false)
          store.move(owner,proposal,'applied',version,now)
          break
        case 'reject':
          if (!['proposed','verified','approved'].includes(proposal.state)) throw new CoreError('conflict')
          store.move(owner,proposal,'rejected',null,now)
          break
        case 'rollback':
          if (proposal.state!=='applied' || proposal.kind==='retrain') throw new CoreError('conflict')
          version = this.#change(owner,proposal,true)
          store.move(owner,proposal,'rolled_back',null,now)
          break
      }
      store.decision(owner,proposal.id,action,now)
      return version && proposal.kind!=='workflow' ? proposal.subject : null
    })
    if (changed) { this.#factory.halt(owner,changed); this.#academy.halt(owner,changed) }
    return this.view(user)
  }

  #configure(owner: string, body: Record<string,unknown>, now: number) {
    exact(body,['action','daily','weekly','hour','weekday','locale','telegram','confirmed'])
    const { daily,weekly,hour,weekday,telegram } = body
    if (typeof daily!=='boolean' || typeof weekly!=='boolean' || typeof telegram!=='boolean' ||
      typeof hour!=='number' || !Number.isInteger(hour) || hour<0 || hour>23 ||
      typeof weekday!=='number' || !Number.isInteger(weekday) || weekday<0 || weekday>6) throw new CoreError('invalid_request')
    const locale = readLocale(body.locale)
    const bound = telegram ? this.#memory.remote.telegram(now) : undefined
    if (telegram && (!bound?.flags.notify || !bound.user || !bound.chat || !daily && !weekly)) throw new CoreError('forbidden')
    const settings: ReportPreferences = { daily,weekly,hour,weekday,locale,telegram }
    this.#memory.accountability.configure(owner,settings,readZone(),bound?.id??null,now)
  }

  #verify(owner: string, proposal: Proposal) {
    const row = this.#memory.factory.agent(owner,proposal.subject,proposal.version)
    if (row.state==='retired' || proposal.evidence.length===0) throw new CoreError('forbidden')
    if (proposal.kind==='workflow') {
      if (!row.builtin || !workflows.includes(proposal.after as Workflow) ||
        JSON.stringify(this.#memory.accountability.workflow(owner))!==proposal.before) throw new CoreError('conflict')
      return
    }
    if (row.builtin) throw new CoreError('forbidden')
    if (proposal.kind==='instructions') {
      const passport = JSON.parse(row.passport) as FactoryPassport
      if (passport.instructions!==proposal.before || proposal.after!==proposal.before+'\n'+instructionNotes[proposal.issue]) throw new CoreError('conflict')
      safeText(proposal.after,1600)
    } else if (proposal.kind==='curriculum') {
      const program = this.#memory.academy.activeProgram(owner,proposal.subject,proposal.version)
      if (!program || program.id!==proposal.before || proposal.after!==curriculumNotes[proposal.issue]) throw new CoreError('conflict')
      this.#program(owner,program,proposal.after)
    }
  }

  #program(owner: string, source: AcademyProgram, lesson?: string) {
    const { id,agent,materialRefs,budgetCents,budgetGroup,deadline,renewalDays,title,objectives,knowledge,sources,modules,mistakes,criteria,exercises } = source
    if (endOfDay(deadline)<=this.#now() || !materialRefs.length) throw new CoreError('forbidden')
    for (const ref of materialRefs) {
      const found = this.#memory.academy.material(owner,ref)
      if (found.status!=='verified' || endOfDay(found.validUntil)<=this.#now()) throw new CoreError('forbidden')
    }
    const content = readProgram({ title,objectives,knowledge,sources,modules,mistakes,criteria:lesson ? [...criteria,lesson] : criteria,exercises })
    return { agent,data:{ ...content,materialRefs,budgetCents,budgetGroup:budgetGroup??id,deadline,renewalDays } }
  }

  #change(owner: string, proposal: Proposal, rollback: boolean) {
    const { subject,version,kind,before,after,appliedVersion } = proposal
    const current = this.#memory.factory.agent(owner,subject,kind==='instructions' && rollback ? appliedVersion : version)
    const academy = this.#memory.academy
    const store = this.#memory.accountability
    if (this.#memory.agents.halted(owner) || this.#memory.agents.active(owner) || academy.active(owner) || this.#memory.factory.active(owner))
      throw new CoreError('busy')
    if (store.held(owner,subject)) throw new CoreError('forbidden')
    if (kind==='workflow') {
      const prior = JSON.parse(before!) as {profile:Workflow;revision:number}
      if (rollback && String(store.workflow(owner).revision)!==appliedVersion) throw new CoreError('conflict')
      return store.setWorkflow(owner,rollback ? prior.profile : after as Workflow)
    }
    if (current.state==='retired') throw new CoreError('forbidden')
    if (kind==='instructions') {
      if (current.builtin) throw new CoreError('forbidden')
      const passport = JSON.parse(current.passport) as FactoryPassport
      const next = this.#memory.factory.revise(owner,subject,current.version,{ ...passport,instructions:safeText(rollback ? before : after,1600) })
      academy.revoke(owner,subject)
      return next
    }
    if (kind==='curriculum') {
      if (rollback && academy.activeProgram(owner,subject,version)?.id!==appliedVersion) throw new CoreError('conflict')
      const prior = academy.program(owner,before!)
      const { agent,data } = this.#program(owner,prior,rollback ? undefined : after)
      const id = randomUUID()
      academy.createProgram(owner,id,agent,data)
      academy.approve(owner,academy.program(owner,id))
      return id
    }
    academy.revoke(owner,subject)
    academy.retrain(owner,{id:subject,version})
    academy.event(owner,'retraining',proposal.id,{id:subject,version})
    return version
  }
}
