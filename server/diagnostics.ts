import type { DatabaseSync } from 'node:sqlite'
import type { DiagnosticState,SystemDiagnostics } from '../shared/diagnostics.ts'
import { examResponseSchema } from './academy/model.ts'
import { readStage,readStructured } from './agents/schema.ts'
import { planFormat } from './knowledge/professional-schema.ts'

export function storageDiagnostics(db:DatabaseSync,owner:string,version:number) {
  const get=(sql:string)=>Number(db.prepare(sql).get(owner)?.count ?? 0)
  const schema=Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  const intact=db.prepare('PRAGMA quick_check(1)').get()?.quick_check==='ok' &&
    !db.prepare('PRAGMA foreign_key_check').get()
  const completed=get("SELECT count(*) AS count FROM research_learning WHERE owner_id=? AND state='completed'")
  const interrupted=get("SELECT count(*) AS count FROM research_learning WHERE owner_id=? AND state IN ('paused','failed')")
  const reviewable=get(`SELECT count(*) AS count FROM research_learning l
    JOIN research_documents d ON d.id=l.document_id AND d.owner_id=l.owner_id
    WHERE l.owner_id=? AND json_valid(l.plan) AND json_valid(l.modules)
      AND l.fingerprint=json_extract(d.info,'$.fingerprint')
      AND json_type(l.plan,'$.approved')='object' AND l.state IN ('paused','failed','completed') AND
      (json_array_length(l.modules)>0 OR json_array_length(l.plan,'$.progress.batches')>0
       OR json_array_length(l.plan,'$.progress.drafts')>0 OR json_array_length(l.plan,'$.progress.questions')>0)`)
  const badStudies=get(`SELECT count(*) AS count FROM research_learning l JOIN research_documents d ON d.id=l.document_id
    WHERE l.owner_id=? AND (NOT json_valid(l.plan) OR NOT json_valid(l.modules) OR d.owner_id<>l.owner_id
      OR l.fingerprint IS NOT json_extract(d.info,'$.fingerprint'))`)
  return {schema,intact:intact && schema===version,completed,interrupted,reviewable,badStudies,
    documents:get('SELECT count(*) AS count FROM research_documents WHERE owner_id=?'),
    agents:get('SELECT count(*) AS count FROM factory_agents WHERE owner_id=? AND builtin IS NULL'),
    programs:get("SELECT count(*) AS count FROM academy_programs WHERE owner_id=? AND state='approved'"),
    grants:Number(db.prepare("SELECT count(*) AS count FROM academy_grants WHERE owner_id=? AND state='active' AND expires>?")
      .get(owner,Date.now())?.count ?? 0),
    incidents:get("SELECT count(*) AS count FROM accountability_incidents WHERE owner_id=?"),
    schedules:get("SELECT count(*) AS count FROM autonomy_schedules WHERE owner_id=?")}
}

export type LocalServices = {backup:DiagnosticState;telegram:DiagnosticState;tailscale:DiagnosticState}

export function systemDiagnostics(storage:ReturnType<typeof storageDiagnostics>|undefined,services:LocalServices,
  billing:SystemDiagnostics['finance'],configuredModels:number,halted:boolean):SystemDiagnostics {
  let contracts:DiagnosticState='ok'
  try {
    readStage('plan','{"summary":"Local check","web":false,"memory":false,"needsOwner":false,"newRole":null}')
    readStage('review','{"reject":[],"concerns":"","disputed":false,"insufficient":false,"followup":null,"calculation":null}')
    readStructured(planFormat([1]),'{"objectives":{"o1":["Local check"]}}')
    readStructured(examResponseSchema,'{"answer":"Local check","limitations":"","evidence":[]}')
  } catch { contracts='error' }
  const blocked=!storage?.intact || Boolean(storage.badStudies) || contracts==='error' || (billing.unknownCount ?? 0)>0 || billing.restoreFence!==false || halted
  const needsEvidence=configuredModels<2 || !storage?.grants
  return {version:1,schema:storage?.schema ?? null,studies:{completed:storage?.completed ?? 0,interrupted:storage?.interrupted ?? 0,
    reviewable:storage?.reviewable ?? 0},finance:billing,
    professional:blocked ? 'blocked' : needsEvidence ? 'needs_evidence' : 'requires_acceptance',
    checks:[
      {area:'sqlite',state:storage?.intact ? 'ok' : 'error'},
      {area:'contracts',state:contracts},
      {area:'research',state:!storage || storage.badStudies ? 'error' : storage.interrupted ? 'attention' : 'ok',count:storage?.documents},
      {area:'roles',state:halted ? 'attention' : 'ok'},
      {area:'models',state:configuredModels ? 'not_checked' : 'not_configured',count:configuredModels},
      {area:'finance',state:billing.unknownCount===null ? 'error' : billing.unknownCount || billing.restoreFence ? 'attention' : 'ok',count:billing.unknownCount ?? undefined},
      {area:'factory',state:storage ? 'ok' : 'not_checked',count:storage?.agents},
      {area:'academy',state:!storage ? 'not_checked' : storage.programs && storage.grants ? 'ok' : 'attention',count:storage?.grants},
      {area:'accountability',state:storage ? 'ok' : 'not_checked',count:storage?.incidents},
      {area:'autonomy',state:storage ? 'ok' : 'not_checked',count:storage?.schedules},
      {area:'telegram',state:services.telegram},{area:'tailscale',state:services.tailscale},{area:'backup',state:services.backup},
      {area:'external',state:'not_checked'},
      {area:'professional',state:blocked || needsEvidence ? 'attention' : 'not_checked'},
    ],
  }
}
