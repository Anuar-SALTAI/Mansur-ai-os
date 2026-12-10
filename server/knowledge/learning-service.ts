import { randomUUID } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { agentRoles } from '../../shared/agents.ts'
import type { DocumentInfo } from '../../shared/knowledge.ts'
import { learningModuleLimit,planLearning,type LearningModule,type LearningObjective,type LearningPlan } from '../../shared/learning.ts'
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
import { estimateLearning,learningModel,ProfessionalSession } from './professional.ts'

type Job={owner:string;id:string;document:string;controller:AbortController;finished:Promise<void>}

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

  quote(owner: string,document: string,body: Record<string,unknown>) {
    exact(body,['locale','goal','preset','researcher','reviewer'])
    this.#permission(owner)
    const plan=this.#plan(body),source=this.#memory.knowledge.info(owner,document)
    const modules=plan.objectives.map((objective)=>this.#lesson(owner,source,plan,objective))
    const estimate=this.#estimate(owner,source,body,plan,modules)
    const now=Date.now()
    for(const [key,ticket] of this.#quotes)if(ticket.expires<=now)this.#quotes.delete(key)
    if(this.#quotes.size>=24)this.#quotes.delete(this.#quotes.keys().next().value!)
    const quote=randomUUID()
    this.#quotes.set(quote,{identity:estimate.quote,expires:now+10*60_000})
    return {...estimate,quote}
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
      if(previous.approved?.maximumNanos!==body.maximumNanos || previous.approved?.researcher!==body.researcher ||
        previous.approved?.reviewer!==body.reviewer || JSON.stringify(previous.plan)!==JSON.stringify(plan))throw new CoreError('conflict')
      return previous
    }
    if(this.#job)throw new CoreError('busy')
    const check=this.#permission(owner)
    const source=knowledge.info(owner,document)
    if(source.task && agents.row(owner,source.task)?.state==='running')throw new CoreError('busy')
    const local=cloud ? plan.objectives.map((objective)=>this.#lesson(owner,source,plan,objective)) : undefined
    const estimate=local && this.#estimate(owner,source,body,plan,local)
    const ticket=quote && this.#quotes.get(quote)
    if(quote && estimate && local){
      if(!ticket || ticket.expires<=Date.now() || ticket.identity!==estimate.quote || body.maximumNanos!==estimate.maximumNanos)
        throw new CoreError('conflict')
      this.#memory.billing.check(owner,estimate.maximumNanos,Date.now())
      for(const module of local)for(const evidence of module.evidence ?? [])assertNoMemorySecrets(evidence.quote.quote)
    }
    const run=knowledge.learning.start(owner,document,source.fingerprint,plan,quote && estimate ? {...estimate,quote} : undefined)
    if(quote)this.#quotes.delete(quote)
    this.#launch(owner,run.id,document,check,local)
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

  #launch(owner: string,id: string,document: string,check: ()=>void,local?: LearningModule[]) {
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
        const questions=await session?.questions()
        for(;;){
          await yieldTurn(undefined,{signal})
          preflight()
          const run=knowledge.learning.get(owner,id)
          const objective=run.plan.objectives[run.modules.length]
          if(source.fingerprint!==run.fingerprint || run.state!=='working' || !objective)throw new CoreError('conflict')
          let module=local?.[run.modules.length] ?? this.#lesson(owner,source,run.plan,objective)
          if(session && questions){
            const indexed=this.#lesson.bind(this,owner,source,run.plan,objective)
            module=await session.lesson(module,run.modules.length+1,questions[run.modules.length],(ids)=>{
              const evidence=indexed().evidence ?? []
              return evidence.filter(({id,complete})=>complete && ids.some((needed)=>Math.abs(needed-id)===1))
            })
          }
          knowledge.learning.checkpoint(owner,run,module)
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

  async stop(owner?: string) {
    const job=this.#job
    if(!job || owner && owner!==job.owner)return
    job.controller.abort()
    await job.finished
  }
}
