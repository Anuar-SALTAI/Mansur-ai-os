import type { DatabaseSync } from 'node:sqlite'
import type { AgentCost } from '../../shared/agents.ts'
import type { Incident, Issue, ModelMetrics, Observation, ObservationOrigin, Proposal, Quality, ReviewEvidence, Totals } from '../../shared/accountability.ts'

// Keep raw task, prompt, report, evidence and provider payload text inside its source table.
const attempts = `WITH attempts AS (
  SELECT t.owner_id AS owner, 'coordination' AS origin, a.role AS subject, a.version, a.id, t.id AS task,
    a.model, a.phase, a.state, coalesce(a.error, CASE WHEN a.state='interrupted' THEN 'interrupted' WHEN a.state='failed' THEN 'task_failed' END) AS error, t.created_at AS at,
    CASE WHEN a.model!='mock' AND a.phase='review' AND a.state='completed'
       AND json_type(a.result,'$.insufficient') IN ('true','false')
       THEN CASE WHEN json_extract(a.result,'$.insufficient')=0 THEN 1 ELSE 0 END END AS verdict,
    CASE WHEN a.role='master' THEN t.state ELSE a.state END AS taskState,a.rowid AS ordinal
  FROM agent_tasks t JOIN agent_assignments a ON a.task_id=t.id WHERE t.owner_id=?
  UNION ALL
  SELECT owner_id,'factory',agent_id,version,id,id,model,'trial',state,coalesce(error,CASE WHEN state IN ('failed','interrupted') THEN state END),started_at,
    CASE WHEN model!='mock' AND expected!='' THEN json_extract(result,'$.criterionMet') END,state,rowid
    FROM factory_trials WHERE owner_id=?
  UNION ALL
  SELECT owner_id,'academy',agent,agent_version,id,id,model,phase,state,coalesce(error,CASE WHEN state IN ('failed','interrupted') THEN state END),started,
    CASE WHEN model!='mock' AND state='completed' AND (phase IN ('practice','exam','reassessment','production')
      OR phase='training' AND json_array_length(result,'$.steps')>0) THEN json_extract(result,'$.passed') END,state,rowid
    FROM academy_runs WHERE owner_id=?
  UNION ALL
  SELECT s.owner_id,'autonomy','master',NULL,r.id,r.id,NULL,'scheduled',r.state,r.problem,r.due_at,NULL,r.state,r.rowid
    FROM autonomy_runs r JOIN autonomy_schedules s ON r.schedule_id=s.id WHERE s.owner_id=? AND r.state IN ('blocked','missed')
      AND NOT EXISTS(SELECT 1 FROM agent_tasks WHERE id=r.id)
)`

const chargeTotals = `coalesce(sum(CASE WHEN c.state IN ('settled','reconciled') THEN c.cost_nanos ELSE 0 END),0) AS spent,
  coalesce(sum(CASE WHEN c.state IN ('reserved','unconfirmed') THEN c.reserved_nanos ELSE 0 END),0) AS held,
  count(c.id) AS metered, count(c.input_tokens) AS withTokens, sum(c.input_tokens) AS inputTokens, sum(c.output_tokens) AS outputTokens`

export const totals = (): Totals => ({ completed:0,failed:0,stopped:0,running:0,blocked:0 })
export const reviewTotals = (): ReviewEvidence => ({ checks:0,technical:0,accepted:0,rejected:0,insufficient:0 })
function stateCounts(column: 'state'|'taskState' = 'state') {
  return `count(*) FILTER (WHERE ${column}='completed') AS completed, count(*) FILTER (WHERE ${column}='failed') AS failed,
    count(*) FILTER (WHERE ${column}='running') AS running, count(*) FILTER (WHERE ${column} IN ('cancelled','interrupted','missed')) AS stopped,
    count(*) FILTER (WHERE ${column}='blocked') AS blocked`
}
type QualityRow = { checked: number; passed: number }
type Count = Totals & QualityRow & { subject: string; model: string | null }
type Spend = AgentCost & { subject: string; model: string; metered: number; withTokens: number; inputTokens: number|null; outputTokens: number|null }
type Review = ReviewEvidence & { subject: string }

export function observedMetrics(db: DatabaseSync, owner: string, from: number, to: number) {
  const args = [owner,owner,owner,owner,from,to]
  // Count a multi-phase coordination task once per participating role. Model columns describe observed attempts.
  const grouped = db.prepare(`${attempts}, ranked AS (
    SELECT *,row_number() OVER (PARTITION BY origin,subject,task ORDER BY row_number_anchor DESC,ordinal DESC) AS position FROM (
      SELECT *, CASE phase WHEN 'report' THEN 4 WHEN 'refine' THEN 3 WHEN 'review' THEN 2 WHEN 'research' THEN 1 ELSE 0 END
        AS row_number_anchor FROM attempts WHERE at>=? AND at<?
    )
  ) SELECT subject,NULL AS model,${stateCounts('taskState')},count(verdict) AS checked,coalesce(sum(verdict),0) AS passed
     FROM ranked WHERE position=1 GROUP BY subject`).all(...args) as Count[]
  const models = db.prepare(`${attempts}
    SELECT subject,model,${stateCounts()},count(verdict) AS checked,coalesce(sum(verdict),0) AS passed
    FROM attempts WHERE at>=? AND at<? AND model IS NOT NULL GROUP BY subject,model`).all(...args) as Count[]
  const charges = db.prepare(`WITH linked AS (
    SELECT c.id,a.role AS subject FROM model_charges c JOIN agent_operations o ON o.id=c.turn_id
      JOIN agent_assignments a ON a.id=o.assignment_id JOIN agent_tasks t ON t.id=a.task_id
      WHERE c.owner_id=? AND t.owner_id=c.owner_id AND c.conversation_id='agent:'||t.id AND c.opened_at>=? AND c.opened_at<?
    UNION ALL SELECT c.id,t.agent_id FROM model_charges c JOIN factory_trials t ON c.conversation_id='factory:'||t.id AND c.turn_id=t.id
      WHERE c.owner_id=? AND t.owner_id=c.owner_id AND c.opened_at>=? AND c.opened_at<?
    UNION ALL SELECT c.id,CASE WHEN o.phase IN ('review','corpus') AND o.model!='mock' THEN 'reviewer' ELSE r.agent END
      FROM model_charges c JOIN academy_operations o ON o.id=c.turn_id JOIN academy_runs r ON r.id=o.run AND r.owner_id=o.owner_id
      WHERE c.owner_id=? AND o.owner_id=c.owner_id AND c.conversation_id='academy:'||r.id AND c.opened_at>=? AND c.opened_at<?
  ) SELECT linked.subject,c.model,${chargeTotals} FROM linked JOIN model_charges c ON c.id=linked.id
    GROUP BY linked.subject,c.model`).all(owner,from,to,owner,from,to,owner,from,to) as Spend[]
  const review = db.prepare(`SELECT subject,sum(checks) AS checks,sum(technical) AS technical,
    sum(accepted) AS accepted,sum(rejected) AS rejected,sum(insufficient) AS insufficient FROM (
    SELECT 'reviewer' AS subject,count(*) FILTER(WHERE model!='mock') AS checks,count(*) FILTER(WHERE model='mock') AS technical,
      coalesce(sum(json_array_length(review,'$.accepted')) FILTER(WHERE model!='mock'),0) AS accepted,
      coalesce(sum(json_extract(review,'$.rejected')) FILTER(WHERE model!='mock'),0) AS rejected,
      coalesce(sum(json_extract(review,'$.insufficient')) FILTER(WHERE model!='mock'),0) AS insufficient
    FROM (SELECT t.review,(SELECT model FROM agent_assignments WHERE task_id=t.id AND phase='review' AND state='completed'
      ORDER BY rowid DESC LIMIT 1) AS model FROM agent_tasks t WHERE owner_id=? AND created_at>=? AND created_at<? AND t.review IS NOT NULL)
    UNION ALL
    SELECT agent,count(*) FILTER(WHERE json_extract(result,'$.reviewer.model')!='mock'),
      count(*) FILTER(WHERE json_extract(result,'$.reviewer.model')='mock'),
      sum(CASE WHEN json_extract(result,'$.reviewer.model')!='mock' AND json_extract(result,'$.reviewer.accepted')=1 THEN 1 ELSE 0 END),
      sum(CASE WHEN json_extract(result,'$.reviewer.model')!='mock' AND json_extract(result,'$.reviewer.accepted')=0 THEN 1 ELSE 0 END),0
    FROM academy_runs WHERE owner_id=? AND started>=? AND started<?
      AND json_type(result,'$.reviewer.accepted') IN ('true','false') GROUP BY agent
    ) GROUP BY subject`).all(owner,from,to,owner,from,to) as Review[]
  const blocks = db.prepare(`SELECT role AS subject,count(*) AS amount FROM agent_audit
    WHERE owner_id=? AND at>=? AND at<? AND role IS NOT NULL AND subject='permission' AND event='blocked' GROUP BY role`)
    .all(owner,from,to) as { subject: string; amount: number }[]
  return { grouped,models,charges,review,blocks }
}

export function modelMetrics(agent: string, observed: ReturnType<typeof observedMetrics>): ModelMetrics[] {
  const rows = observed.models.filter(({subject})=>subject===agent)
  const charges = observed.charges.filter(({subject})=>subject===agent)
  return [...new Set([...rows,...charges].map(({model})=>model).filter((model)=>model!==null))].map((model)=>{
    const data = rows.find((row)=>row.model===model)
    const cost = charges.find((row)=>row.model===model)
    return { model,...counts(data), spent:cost?.spent ?? 0,held:cost?.held ?? 0,metered:cost?.metered ?? 0,
      withTokens:cost?.withTokens ?? 0,inputTokens:cost?.inputTokens ?? undefined,outputTokens:cost?.outputTokens ?? undefined,quality:quality(data) }
  })
}
export function counts(row?: Totals): Totals {
  return row ? { completed:row.completed,failed:row.failed,stopped:row.stopped,running:row.running,blocked:row.blocked } : totals()
}
export function quality(row?: QualityRow): Quality | undefined {
  return row?.checked ? { checked:row.checked,passed:row.passed } : undefined
}

type Finding = { id: string; origin: ObservationOrigin; subject: string; version?: string; task: string; at: number; error?: string; verdict?: number; review?: string }
export function detectIssue(row: Finding): Issue | undefined {
  if (row.error && ['forbidden','cloud_consent','internet_consent','internet_off'].includes(row.error)) return 'rights_blocked'
  if (row.error && ['budget_limit','price_unknown','backup_finance'].includes(row.error)) return 'budget_blocked'
  if (row.error && /^(?:provider_.*|connection_lost|timeout|cloud_disabled)$/u.test(row.error)) return 'provider_failure'
  if (row.error === 'interrupted') return 'interrupted'
  if (row.error) return 'task_failed'
  if (row.review === 'incorrect') return 'incorrect_calculation'
  if (row.review === 'insufficient') return 'unsupported_result'
  if (row.verdict === 0) return 'criterion_failed'
}

export function findings(db: DatabaseSync, owner: string, from: number) {
  return db.prepare(`${attempts}, candidates AS (
    SELECT id,origin,subject,version,task,at,error,verdict,NULL AS review FROM attempts
    WHERE at>=? AND (error IS NOT NULL OR verdict=0 AND origin!='coordination')
    UNION ALL SELECT a.id,'coordination','reviewer',a.version,a.task_id,t.created_at,NULL,NULL,
      CASE WHEN json_extract(a.result,'$.arithmetic')='incorrect' THEN 'incorrect' ELSE 'insufficient' END
      FROM agent_assignments a JOIN agent_tasks t ON t.id=a.task_id
      WHERE t.owner_id=? AND t.created_at>=? AND a.phase='review' AND a.model!='mock'
        AND (json_extract(a.result,'$.arithmetic')='incorrect' OR json_extract(a.result,'$.insufficient')=1)
  )
  SELECT c.* FROM candidates c WHERE NOT EXISTS(
    SELECT 1 FROM accountability_incidents i WHERE i.owner_id=? AND i.origin=c.origin AND i.entry=c.id
  ) ORDER BY c.at DESC LIMIT 240`).all(owner,owner,owner,owner,from,owner,from,owner) as unknown as Finding[]
}

// Retest comparisons match the original criterion/input as well as the same model.
export function comparedQuality(db: DatabaseSync, owner: string, proposal: Proposal) {
  type Case = { model: string; phase: string; signature: string; checked: number; passed: number }
  if (proposal.kind==='retrain' || proposal.state!=='applied') return { status:'insufficient' as const }
  const curricula = proposal.kind==='curriculum'
  const workflow = proposal.kind==='workflow'
  const statement = curricula ? `SELECT r.model,r.phase,json_extract(p.data,'$.exercises['||r.exercise||']') AS signature,
    count(*) AS checked,sum(json_extract(r.result,'$.passed')) AS passed
    FROM academy_runs r JOIN academy_programs p ON p.owner_id=r.owner_id AND p.id=r.program
    WHERE r.owner_id=? AND r.program=? AND r.phase='practice' AND r.state='completed' AND r.model!='mock'
      AND json_type(r.result,'$.passed') IN ('true','false') AND r.started`
    : workflow ? `SELECT a.model,a.phase,json_array(t.goal,(SELECT json_group_array(json_array(source,excerpt))
        FROM (SELECT source,excerpt FROM agent_evidence WHERE task_id=t.id ORDER BY number))) AS signature,
        count(*) AS checked,sum(CASE WHEN json_extract(t.review,'$.insufficient')=0 THEN 1 ELSE 0 END) AS passed
      FROM agent_tasks t JOIN agent_assignments a ON a.id=(SELECT id FROM agent_assignments WHERE task_id=t.id AND phase='review'
        AND state='completed' ORDER BY rowid DESC LIMIT 1)
      WHERE t.owner_id=? AND a.version=? AND a.model!='mock' AND json_type(t.review,'$.insufficient') IN ('true','false') AND t.created_at`
    : `SELECT model,'trial' AS phase,json_array(task,expected) AS signature,count(*) AS checked,sum(json_extract(result,'$.criterionMet')) AS passed
      FROM factory_trials WHERE owner_id=? AND agent_id=? AND version=? AND state='completed' AND model!='mock' AND expected!=''
      AND json_type(result,'$.criterionMet') IN ('true','false') AND started_at`
  const before = curricula ? [proposal.before!] : workflow ? [proposal.version] : [proposal.subject,proposal.version]
  const after = curricula || workflow ? (curricula ? [proposal.appliedVersion!] : before) : [proposal.subject,proposal.appliedVersion!]
  const grouping = ' GROUP BY 1,2,3 ORDER BY checked DESC,1,2,3 LIMIT 100'
  const previous = db.prepare(statement + '<?' + grouping).all(owner,...before,proposal.appliedAt!) as Case[]
  const current = db.prepare(statement + '>=?' + grouping).all(owner,...after,proposal.appliedAt!) as Case[]
  for (const first of previous) {
    const second = current.find((row)=>row.phase===first.phase && row.model===first.model && row.signature===first.signature)
    if (second) return { status:'observed' as const,model:first.model,activity:first.phase,before:quality(first),after:quality(second) }
  }
  return { status:'insufficient' as const }
}

export function reportTotals(db: DatabaseSync, owner: string, from: number, to: number) {
  return db.prepare(`SELECT ${stateCounts()} FROM (
    SELECT state FROM agent_tasks WHERE owner_id=? AND created_at>=? AND created_at<?
    UNION ALL SELECT state FROM factory_trials WHERE owner_id=? AND started_at>=? AND started_at<?
    UNION ALL SELECT state FROM academy_runs WHERE owner_id=? AND started>=? AND started<?
    UNION ALL SELECT r.state FROM autonomy_runs r JOIN autonomy_schedules s ON s.id=r.schedule_id
      WHERE s.owner_id=? AND r.due_at>=? AND r.due_at<? AND r.state IN ('blocked','missed')
        AND NOT EXISTS(SELECT 1 FROM agent_tasks WHERE id=r.id)
  )`).get(owner,from,to,owner,from,to,owner,from,to,owner,from,to) as Totals
}

export function officeEvents(db: DatabaseSync, owner: string) {
  return db.prepare(`SELECT * FROM (
    SELECT 'agent:'||sequence AS id,'coordination' AS origin,coalesce(role,'master') AS subject,NULL AS version, task_id AS task,
      subject AS phase,at,CASE
      WHEN event IN ('stop','pause','revoke','cancel','cancelled','interrupted') THEN 'stopped'
      WHEN event='failed' OR event='blocked' THEN 'error'
      WHEN event='completed' OR event='recovered' THEN 'completed'
      WHEN subject='refine' THEN 'meeting' WHEN subject='research' THEN 'researching' WHEN subject='review' THEN 'checking' ELSE 'working' END AS state
      FROM agent_audit WHERE owner_id=? AND (
        subject IN ('plan','research','review','refine','report','task') AND event IN ('assigned','completed','failed','cancelled','interrupted','recovered')
        OR subject='owner' AND event IN ('stop','pause','revoke','cancel')
        OR subject='permission' AND event='blocked')
    UNION ALL
    SELECT 'factory:'||sequence,'factory',agent,version,assignment,kind,at,
      CASE WHEN kind='assigned' THEN 'working' WHEN kind='completed' THEN 'completed' WHEN kind='failed' THEN 'error' ELSE 'stopped' END
      FROM factory_events WHERE owner_id=? AND kind IN ('assigned','completed','failed','cancelled','interrupted','paused','isolated','retired')
    UNION ALL
    SELECT 'academy:'||e.sequence,'academy',e.agent,e.version,e.reference,e.kind,e.at,
      CASE WHEN e.kind='incident' OR e.kind='failed' THEN 'error' WHEN e.kind IN ('interrupted','cancelled','revoked','expired') THEN 'stopped'
      WHEN e.kind='completed' OR e.kind='admitted' THEN 'completed' WHEN e.kind IN ('exam','reassessment','review') THEN 'checking'
      WHEN e.kind='production' THEN 'working' ELSE 'training' END
      FROM academy_events e WHERE e.owner_id=? AND e.agent IS NOT NULL
      AND e.kind IN ('study','practice','training','review','exam','reassessment','production','completed','failed','incident','interrupted','cancelled','revoked','expired','admitted')
    UNION ALL
    SELECT 'schedule:'||r.id,'autonomy','master',NULL,r.id,'scheduled',coalesce(r.ended_at,r.due_at),
      CASE WHEN r.state='completed' THEN 'completed' WHEN r.state IN ('failed','blocked') THEN 'error'
      WHEN r.state='running' THEN 'working' ELSE 'stopped' END
      FROM autonomy_runs r JOIN autonomy_schedules s ON r.schedule_id=s.id WHERE s.owner_id=? AND r.state!='queued'
  ) ORDER BY at DESC,id DESC LIMIT 120`).all(owner,owner,owner,owner) as unknown as Observation[]
}

export function livePhases(db: DatabaseSync, owner: string) {
  return db.prepare(`SELECT a.role AS subject,a.phase FROM agent_assignments a JOIN agent_tasks t ON t.id=a.task_id
      WHERE t.owner_id=? AND a.state='running' AND t.state='running'
    UNION ALL SELECT agent_id,'trial' FROM factory_trials WHERE owner_id=? AND state='running'
    UNION ALL SELECT agent,phase FROM academy_runs WHERE owner_id=? AND state='running'`)
    .all(owner,owner,owner) as { subject: string; phase: string }[]
}
export function phaseState(phase: string | undefined): Observation['state'] {
  if (phase === undefined) return 'waiting'
  if (phase === 'research') return 'researching'
  if (phase === 'review' || phase === 'exam' || phase === 'reassessment') return 'checking'
  if (phase === 'refine') return 'meeting'
  if (['study','practice','training','corpus'].includes(phase)) return 'training'
  return 'working'
}
export const severityFor = (issue: Issue): Incident['severity'] =>
  issue==='security_violation' ? 'critical' : issue==='budget_blocked' || issue==='rights_blocked' ? 'information' : 'warning'
