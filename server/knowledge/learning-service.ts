import { randomUUID } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { agentRoles } from '../../shared/agents.ts'
import type { DocumentInfo } from '../../shared/knowledge.ts'
import { learningModuleLimit,planLearning,type LearningCheckpoint,type LearningDraft,type LearningEstimate,type LearningModule,type LearningObjective,type LearningPlan,type LearningRun } from '../../shared/learning.ts'
import { locales,type Locale } from '../../shared/protocol.ts'
import { day } from '../academy/validation.ts'
import { taskId } from '../agents/request.ts'
import { CoreError } from '../errors.ts'
import { exact,safeText } from '../factory/passport.ts'
import { isOfficial } from '../internet/sources.ts'
import { publicTarget } from '../internet/transport.ts'
import type { Memory } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import { ProviderError } from '../providers/model.ts'
import type { ModelRouter } from '../providers/router.ts'
import { researchLesson } from './lesson.ts'
import { estimateLearning,estimateSynthesis,learningModel,ProfessionalSession,reusableBatches,reusableDrafts } from './professional.ts'
import { controlQuestions,localSynthesisCheck,readyForSynthesis,reviewedModule } from './synthesis.ts'

type Job={owner:string;id:string;document:string;controller:AbortController;finished:Promise<void>}
type ReusedStudy={module:LearningModule;questions:string[];cached:LearningCheckpoint[];drafts:LearningDraft[]}

export class ProfessionalLearning {
  readonly #memory: Memory
  readonly #models: ModelRouter
  readonly #quotes=new Map<string,{identity:string;expires:number}>()
  #job?: Job

  constructor(memory: Memory,models: ModelRouter){this.#memory=memory;this.#models=models}
  active(document: string) {return this.#job?.document===document}

  list(owner: string,document: string) {
    this.#memory.knowledge.info(owner,document)
    return this.#memory.knowledge.learning.list(owner,document)
  }

  view(owner: string,id: string) {
    return this.#memory.knowledge.learning.get(owner,id)
  }

  #permission(owner: string) {
    const agents=this.#memory.agents
    const grants=agentRoles.map((role)=>({role,generation:agents.generation(owner,role)}))
    const check=()=>{
      if(grants.some(({role,generation})=>!agents.allowed(owner,role,generation)))throw new CoreError('forbidden')
    }
    check()
    return check
  }

  #plan(body: Record<string,unknown>) {
    if(!locales.includes(body.locale as Locale) || typeof body.preset!=='boolean')throw new CoreError('invalid_request')
    const goal=safeText(body.goal,1200,body.preset ? 0 : 1)
    const plan=planLearning(body.locale as Locale,goal,body.preset)
    if(!plan.objectives.length || plan.objectives.length>learningModuleLimit || plan.objectives.some(({title})=>title.length>175))
      throw new CoreError('invalid_request')
    return plan
  }

  #lesson(owner: string,source: DocumentInfo,plan: LearningPlan,objective: LearningObjective) {
    const {knowledge}=this.#memory
    const first=knowledge.selection(owner,source.id,objective.title,6)
    return researchLesson(source,objective,plan.locale,first,()=>knowledge.sections(owner,source.id),
      (number)=>knowledge.byNumber(owner,source.id,number))
  }

  #estimate(owner: string,source: DocumentInfo,body: Record<string,unknown>,plan: LearningPlan,modules: LearningModule[]) {
    return estimateLearning(this.#memory,this.#models,owner,source,plan,modules,learningModel(body.researcher),learningModel(body.reviewer))
  }

  #ticket(estimate:LearningEstimate) {
    const now=Date.now()
    for(const [key,ticket] of this.#quotes)if(ticket.expires<=now)this.#quotes.delete(key)
    if(this.#quotes.size>=24)this.#quotes.delete(this.#quotes.keys().next().value!)
    const quote=randomUUID()
    this.#quotes.set(quote,{identity:estimate.quote,expires:now+10*60_000})
    return {...estimate,quote}
  }

  #approve(owner:string,quote:string,maximumNanos:unknown,estimate:LearningEstimate) {
    const ticket=this.#quotes.get(quote)
    if(!ticket || ticket.expires<=Date.now() || ticket.identity!==estimate.quote || maximumNanos!==estimate.maximumNanos)
      throw new CoreError('conflict')
    this.#memory.billing.check(owner,estimate.maximumNanos,Date.now())
    return {...estimate,quote}
  }

  quote(owner: string,document: string,body: Record<string,unknown>) {
    exact(body,['locale','goal','preset','researcher','reviewer'])
    this.#permission(owner)
    const plan=this.#plan(body),source=this.#memory.knowledge.info(owner,document)
    const modules=plan.objectives.map((objective)=>this.#lesson(owner,source,plan,objective))
    return this.#ticket(this.#estimate(owner,source,body,plan,modules))
  }

  start(owner: string,document: string,body: Record<string,unknown>) {
    const cloud=Object.hasOwn(body,'quote')
    exact(body,cloud ? ['confirmed','locale','goal','preset','researcher','reviewer','quote','maximumNanos','cloudConsent'] :
      ['confirmed','locale','goal','preset'])
    if(body.confirmed!==true || cloud && (body.cloudConsent!==true || !taskId(body.quote)))throw new CoreError('invalid_request')
    const quote=cloud ? body.quote as string : undefined
    const plan=this.#plan(body)
    const {knowledge,agents}=this.#memory
    const previous=quote && knowledge.learning.approvedRun(owner,document,quote)
    if(previous){
      if(previous.reuse || previous.approved?.maximumNanos!==body.maximumNanos || previous.approved?.researcher!==body.researcher ||
        previous.approved?.reviewer!==body.reviewer || JSON.stringify(previous.plan)!==JSON.stringify(plan))throw new CoreError('conflict')
      return previous
    }
    if(this.#job)throw new CoreError('busy')
    const check=this.#permission(owner)
    const source=knowledge.info(owner,document)
    if(source.task && agents.row(owner,source.task)?.state==='running')throw new CoreError('busy')
    const local=cloud ? plan.objectives.map((objective)=>this.#lesson(owner,source,plan,objective)) : undefined
    const approved=quote && local ? this.#approve(owner,quote,body.maximumNanos,this.#estimate(owner,source,body,plan,local)) : undefined
    if(local){
      for(const module of local)for(const evidence of module.evidence ?? [])assertNoMemorySecrets(evidence.quote.quote)
    }
    const run=knowledge.learning.start(owner,document,source.fingerprint,plan,approved)
    if(quote)this.#quotes.delete(quote)
    this.#launch(owner,run.id,document,check,local)
    return this.view(owner,run.id)
  }

  #storedModule(owner:string,run:LearningRun,source:DocumentInfo,index:number) {
    const module=run.modules[index]
    if(module)return {module,cached:[],drafts:[]}
    const objective=run.plan.objectives[index]
    const batches=run.progress?.batches.filter(({module})=>module===index+1).toSorted((a,b)=>a.batch-b.batch) ?? []
    const savedDrafts=run.progress?.drafts?.filter(({module})=>module===index+1) ?? []
    if(!objective || !run.approved || (!batches.length && !savedDrafts.length && !run.progress?.questions?.[index]))return
    const lesson=this.#lesson(owner,source,run.plan,objective)
    const drafts=reusableDrafts(lesson,savedDrafts)
    const pending=new Set(drafts.map(({batch})=>batch))
    const cached=reusableBatches(lesson,batches).filter(({batch})=>!pending.has(batch))
    try {
      return {module:reviewedModule(lesson,run.approved.reviewer,cached),cached,drafts}
    } catch(error){
      if(!(error instanceof CoreError && error.code==='conflict'))throw error
      return {module:lesson,cached:[],drafts:[]}
    }
  }

  #storedCheck(owner:string,run:LearningRun,source:DocumentInfo,index:number,study:ReusedStudy) {
    const {module,questions,cached,drafts}=study
    return localSynthesisCheck(module,index+1,(number)=>this.#memory.knowledge.byNumber(owner,source.id,number),questions,
      Boolean(run.approved && run.fingerprint===source.fingerprint && source.origin!=='import' && source.url?.startsWith('https:') &&
        !run.cost.held && ['completed','failed','paused'].includes(run.state)),cached.length>0 || drafts.length>0 || Boolean(run.progress?.questions?.[index] && module.evidence?.some(({complete})=>complete)))
  }

  diagnostics(owner:string,id:string) {
    const run=this.view(owner,id),source=this.#memory.knowledge.info(owner,run.document)
    return run.plan.objectives.flatMap((_,index)=>{
      const study=this.#storedModule(owner,run,source,index)
      return study ? [this.#storedCheck(owner,run,source,index,{...study,questions:controlQuestions(run,index)})] : []
    })
  }

  #storedEstimate(owner:string,run:LearningRun,number:unknown) {
    if(typeof number!=='number' || !Number.isSafeInteger(number) || number<1 || number>run.plan.objectives.length)
      throw new CoreError('invalid_request')
    const index=number-1, source=this.#memory.knowledge.info(owner,run.document)
    const study=this.#storedModule(owner,run,source,index)
    const questions=controlQuestions(run,index)
    if(!study || !this.#storedCheck(owner,run,source,index,{...study,questions}).canReview)throw new CoreError('conflict')
    return {estimate:estimateSynthesis(this.#memory,this.#models,owner,run,index,study.module,questions,study.cached,study.drafts),...study,questions,index}
  }

  synthesisQuote(owner:string,id:string,body:Record<string,unknown>) {
    exact(body,['module'])
    this.#permission(owner)
    return this.#ticket(this.#storedEstimate(owner,this.view(owner,id),body.module).estimate)
  }

  startSynthesis(owner:string,id:string,body:Record<string,unknown>) {
    exact(body,['module','confirmed','quote','maximumNanos','cloudConsent'])
    if(body.confirmed!==true || body.cloudConsent!==true || !taskId(body.quote))throw new CoreError('invalid_request')
    const original=this.view(owner,id)
    const {knowledge}=this.#memory
    const previous=knowledge.learning.approvedRun(owner,original.document,body.quote)
    if(previous){
      if(previous.reuse?.run!==id || previous.reuse.module!==body.module || previous.approved?.maximumNanos!==body.maximumNanos)
        throw new CoreError('conflict')
      return previous
    }
    if(this.#job)throw new CoreError('busy')
    const check=this.#permission(owner)
    const {estimate,module,questions,index,cached,drafts}=this.#storedEstimate(owner,original,body.module)
    const approved=this.#approve(owner,body.quote,body.maximumNanos,estimate)
    const plan={...original.plan,objectives:[{...original.plan.objectives[index],aspects:questions}]}
    const run=knowledge.learning.start(owner,original.document,original.fingerprint,plan,approved,{run:id,module:index+1},original.edition)
    this.#quotes.delete(body.quote)
    this.#launch(owner,run.id,run.document,check,undefined,{module,questions,cached,drafts})
    return this.view(owner,run.id)
  }

  manage(owner: string,id: string,body: Record<string,unknown>) {
    if(body.confirmed!==true || !taskId(id))throw new CoreError('invalid_request')
    const run=this.view(owner,id)
    const {knowledge}=this.#memory
    if(body.action==='attest'){
      exact(body,['action','confirmed','revision','effective','url'])
      this.#permission(owner)
      const source=knowledge.info(owner,run.document)
      const revision=day(body.revision)
      const effective=body.effective===null ? undefined : day(body.effective)
      const url=publicTarget(safeText(body.url,500))
      try { assertNoMemorySecrets(decodeURIComponent(url.href)) } catch { throw new CoreError('invalid_request') }
      if(url.protocol!=='https:' || source.origin==='publisher' && !isOfficial(url.href) ||
        Date.parse(revision)>Date.now() || source.revised && source.revised!==revision ||
        source.effective && source.effective!==effective || source.fallback?.edition==='different' ||
        run.plan.legislation && (!effective || Date.parse(effective)>Date.now()))
        throw new CoreError('conflict')
      knowledge.learning.attest(owner,id,{revision,effective,url:url.href,checkedAt:Date.now()})
    } else {
      exact(body,['action','confirmed'])
      if(body.action==='pause'){
        if(this.#job?.owner===owner && this.#job.id===id)this.#job.controller.abort()
        knowledge.learning.pause(owner,id)
      } else if(body.action==='resume'){
        if(this.#job)throw new CoreError('busy')
        if(run.approved)throw new CoreError('conflict')
        this.#launch(owner,id,run.document,this.#permission(owner))
      } else throw new CoreError('invalid_request')
    }
    return this.view(owner,id)
  }

  #launch(owner: string,id: string,document: string,check: ()=>void,local?: LearningModule[],reused?:ReusedStudy) {
    const {knowledge}=this.#memory
    knowledge.learning.claim(owner,id)
    const controller=new AbortController()
    const job:Job={owner,id,document,controller,finished:Promise.resolve()}
    this.#job=job
    job.finished=(async()=>{
      try{
        const source=knowledge.info(owner,document)
        const initial=knowledge.learning.get(owner,id)
        const deadline=AbortSignal.timeout(15*60_000)
        const signal=AbortSignal.any([controller.signal,deadline])
        const preflight=()=>{
          if(deadline.aborted)throw new CoreError('timeout')
          signal.throwIfAborted()
          check()
          if(knowledge.learning.get(owner,id).state!=='working')throw new CoreError('conflict')
        }
        const session=initial.approved && new ProfessionalSession(this.#memory,this.#models,owner,{...initial,approved:initial.approved},signal,preflight)
        if(session && reused){
          knowledge.learning.saveQuestions(owner,id,[reused.questions])
          for(const batch of reused.cached)knowledge.learning.saveReviewedBatch(owner,id,{...batch,module:1})
          for(const draft of reused.drafts)knowledge.learning.saveDraft(owner,id,{...draft,module:1})
          const read=(ids:number[])=>this.#adjacent(reused.module,ids)
          if(readyForSynthesis(reused.module))await session.synthesize(reused.module,reused.questions,1)
          else await session.lesson(reused.module,1,reused.questions,read,reused.cached,reused.drafts)
          return
        }
        const questions=await session?.questions()
        for(;;){
          await yieldTurn(undefined,{signal})
          preflight()
          const run=knowledge.learning.get(owner,id)
          const objective=run.plan.objectives[run.modules.length]
          if(source.fingerprint!==run.fingerprint || run.state!=='working' || !objective)throw new CoreError('conflict')
          const module=local?.[run.modules.length] ?? this.#lesson(owner,source,run.plan,objective)
          if(session && questions)await session.lesson(module,run.modules.length+1,questions[run.modules.length],(ids)=>this.#adjacent(module,ids))
          else knowledge.learning.checkpoint(owner,run,module)
          if(run.modules.length+1===run.plan.objectives.length)return
        }
      } catch(error) {
        if(controller.signal.aborted || error instanceof CoreError && error.code==='forbidden')knowledge.learning.pause(owner,id)
        else knowledge.learning.fail(owner,id,error instanceof CoreError || error instanceof ProviderError ? error.code :
          error instanceof Error && error.name==='TimeoutError' ? 'timeout' : 'server_error')
      } finally {this.#job=undefined}
    })()
    void job.finished.catch(()=>{console.error('[mansur] learning_storage_error')})
  }

  #adjacent(module:LearningModule,ids:number[]) {
    return (module.evidence ?? [])
      .filter(({id,complete})=>complete && ids.some((needed)=>Math.abs(needed-id)===1))
  }

  async stop(owner?: string) {
    const job=this.#job
    if(!job || owner && owner!==job.owner)return
    job.controller.abort()
    await job.finished
  }
}
