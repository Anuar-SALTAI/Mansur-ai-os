import { setImmediate as yieldTurn } from 'node:timers/promises'
import { agentRoles } from '../../shared/agents.ts'
import { learningModuleLimit,planLearning } from '../../shared/learning.ts'
import { locales,type Locale } from '../../shared/protocol.ts'
import { day } from '../academy/validation.ts'
import { taskId } from '../agents/request.ts'
import { CoreError } from '../errors.ts'
import { exact,safeText } from '../factory/passport.ts'
import { isOfficial } from '../internet/sources.ts'
import { publicTarget } from '../internet/transport.ts'
import type { Memory } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import { researchLesson } from './lesson.ts'

type Job={owner:string;id:string;document:string;controller:AbortController;finished:Promise<void>}

export class ProfessionalLearning {
  readonly #memory: Memory
  #job?: Job

  constructor(memory: Memory){this.#memory=memory}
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

  start(owner: string,document: string,body: Record<string,unknown>) {
    exact(body,['confirmed','locale','goal','preset'])
    if(body.confirmed!==true || !locales.includes(body.locale as Locale) || typeof body.preset!=='boolean')throw new CoreError('invalid_request')
    const goal=safeText(body.goal,1200,body.preset ? 0 : 1)
    if(this.#job)throw new CoreError('busy')
    const check=this.#permission(owner)
    const {knowledge,agents}=this.#memory
    const source=knowledge.info(owner,document)
    if(source.task && agents.row(owner,source.task)?.state==='running')throw new CoreError('busy')
    const plan=planLearning(body.locale as Locale,goal,body.preset)
    if(!plan.objectives.length || plan.objectives.length>learningModuleLimit || plan.objectives.some(({title})=>title.length>175))
      throw new CoreError('invalid_request')
    const run=knowledge.learning.start(owner,document,source.fingerprint,plan)
    this.#launch(owner,run.id,document,check)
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
        this.#launch(owner,id,run.document,this.#permission(owner))
      } else throw new CoreError('invalid_request')
    }
    return this.view(owner,id)
  }

  #launch(owner: string,id: string,document: string,check: ()=>void) {
    const {knowledge}=this.#memory
    knowledge.learning.claim(owner,id)
    const controller=new AbortController()
    const job:Job={owner,id,document,controller,finished:Promise.resolve()}
    this.#job=job
    job.finished=(async()=>{
      try{
        const source=knowledge.info(owner,document)
        for(;;){
          await yieldTurn(undefined,{signal:controller.signal})
          check()
          const run=knowledge.learning.get(owner,id)
          const objective=run.plan.objectives[run.modules.length]
          if(source.fingerprint!==run.fingerprint || run.state!=='working' || !objective)throw new CoreError('conflict')
          const first=knowledge.selection(owner,document,objective.title,6)
          const module=researchLesson(source,objective,run.plan.locale,first,
            ()=>knowledge.sections(owner,document),(number)=>knowledge.byNumber(owner,document,number))
          knowledge.learning.checkpoint(owner,run,module)
          if(run.modules.length+1===run.plan.objectives.length)return
        }
      } catch(error) {
        knowledge.learning.pause(owner,id,!controller.signal.aborted && !(error instanceof CoreError && error.code==='forbidden'))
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
