import { randomUUID } from 'node:crypto'
import type { FactoryPassport } from '../../shared/factory.ts'
import { CoreError } from '../errors.ts'
import { draftPassport } from '../factory/passport.ts'
import { Memory } from '../memory.ts'
import { abortable } from '../providers/abortable.ts'
import { tenderContent } from './tender.ts'

export function textScope(passport: FactoryPassport, model: string) {
  return passport.tools.length === 1 && passport.tools[0] === 'model.generate' &&
    passport.dataScopes.length === 1 && passport.dataScopes[0] === 'trial-input' && passport.models.includes(model)
}

function rejected(work: () => unknown, code: string) {
  try { work(); return false } catch (error) { return error instanceof CoreError && error.code === code }
}

// Independent executable checks run in a disposable local SQLite database. They use
// no production data, credentials or provider calls, and never change owner permissions.
export async function operationalChecks() {
  const db = new Memory(':memory:')
  try {
    const owner = 'local-owner', agent = randomUUID(), program = randomUUID(), id = randomUUID(), op = randomUUID()
    const passport = draftPassport('Synthetic evaluation fixture','ru')
    db.factory.propose(owner,agent,'Synthetic evaluation fixture',passport)
    db.factory.decide(owner,agent,1,'approve',passport)
    const address = { id: agent,version: '1' }
    db.academy.createProgram(owner,program,address,{ ...tenderContent, materialRefs: [], budgetCents: 1,
      deadline: '2099-01-01',renewalDays: 14 })
    const job = { id,program,agent:address,model:'mock',phase:'study' as const,budgetCents:1 }
    db.academy.start(owner,job)
    const quote = { model:'synthetic',tariffVersion:'test',maxNanos:1000,openedAt:Date.now() }
    const reserve = () => db.academy.reserve(owner,job,op,'study',quote,()=>{})
    const scope = textScope(passport,'mock') && !textScope({ ...passport,tools:['model.generate','web.fetch'] },'mock')
    const budget = rejected(() => db.academy.checkBudget(owner,job,10_000_001),'budget_limit')
    reserve()
    const replay = rejected(reserve,'conflict') && db.academy.run(owner,id).cost.held === 1000
    const controller = new AbortController()
    const pending = abortable(() => new Promise<never>(() => {}),controller.signal)
    controller.abort()
    const cancellation = await pending.then(() => false, () => true)
    const generation = db.agents.generation(owner,'master')
    db.agents.change(owner,{ action:'stop' })
    const stop = !db.agents.allowed(owner,'master',generation)
    db.recoverInterrupted()
    const outcome = db.academy.run(owner,id)
    const recovery = outcome.state === 'interrupted' && outcome.cost.held === 1000 && db.billing.report(owner).pending.length === 1
    return { scope,budget,replay,cancellation,stop,recovery }
  } finally { db.close() }
}
