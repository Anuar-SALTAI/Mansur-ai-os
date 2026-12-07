import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Decision, Incident, Issue, Proposal, ProposalState, Report, ReportCadence, ReportPreferences } from '../../shared/accountability.ts'
import { CoreError } from '../errors.ts'
import { comparedQuality, detectIssue, findings, livePhases, observedMetrics, officeEvents, phaseState, reportTotals, severityFor } from './observations.ts'

export const accountabilityMigration = `
  CREATE TABLE accountability_incidents (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, origin TEXT NOT NULL, entry TEXT NOT NULL, subject TEXT NOT NULL,
    version TEXT, task TEXT NOT NULL, at INTEGER NOT NULL, issue TEXT NOT NULL, severity TEXT NOT NULL, resolved_at INTEGER,
    PRIMARY KEY(owner_id,id), UNIQUE(owner_id,origin,entry,issue)
  );
  CREATE INDEX accountability_incident_subject ON accountability_incidents(owner_id,subject,at);
  CREATE TABLE accountability_proposals (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, subject TEXT NOT NULL, version TEXT NOT NULL, kind TEXT NOT NULL, issue TEXT NOT NULL,
    evidence TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL, verified_at INTEGER, applied_at INTEGER, applied_version TEXT,
    before_value TEXT, after_value TEXT, fingerprint TEXT NOT NULL, PRIMARY KEY(owner_id,id), UNIQUE(owner_id,fingerprint)
  );
  CREATE INDEX accountability_proposal_subject ON accountability_proposals(owner_id,subject,state,at);
  CREATE TABLE accountability_decisions (
    sequence INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, proposal TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX accountability_decision_owner ON accountability_decisions(owner_id,sequence);
  CREATE TABLE accountability_workflows (
    owner_id TEXT PRIMARY KEY, profile TEXT NOT NULL, revision INTEGER NOT NULL
  );
  CREATE TABLE accountability_preferences (
    owner_id TEXT PRIMARY KEY, settings TEXT NOT NULL, zone TEXT NOT NULL, device TEXT, configured_at INTEGER NOT NULL
  );
  CREATE TABLE accountability_reports (
    owner_id TEXT NOT NULL, id TEXT NOT NULL, cadence TEXT NOT NULL, period_from INTEGER NOT NULL, period_to INTEGER NOT NULL,
    at INTEGER NOT NULL, zone TEXT NOT NULL, locale TEXT NOT NULL, device TEXT, attempted INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL, PRIMARY KEY(owner_id,id), UNIQUE(owner_id,cadence,period_to,zone)
  );
`

type Stored = Omit<Proposal, 'evidence'|'comparison'> & { evidence: string; fingerprint: string }
type NewProposal = Pick<Proposal,'subject'|'version'|'kind'|'issue'|'evidence'|'before'|'after'>
const proposalFields = 'id,subject,version,kind,issue,evidence,state,at,verified_at AS verifiedAt,applied_at AS appliedAt,applied_version AS appliedVersion,before_value AS before,after_value AS after,fingerprint'
const parse = ({ evidence, fingerprint: _fingerprint, ...row }: Stored): Proposal => ({ ...row,evidence:JSON.parse(evidence) as string[] })
type Schedule = ReportPreferences & { zone: string; device?: string; configured: number }
type ReportRow = Omit<Report,'summary'> & { summary:string }
const reportFields = 'id,cadence,period_from AS "from",period_to AS "to",at,zone,summary'

export const defaultPreferences: ReportPreferences = { daily:false,weekly:false,hour:8,weekday:1,locale:'ru',telegram:false }
export const workflows = ['standard','evidence','uncertainty','arithmetic'] as const
export type Workflow = typeof workflows[number]

export class AccountabilityStore {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) { this.#db = db }

  atomic<T>(write: () => T) {
    this.#db.exec('BEGIN IMMEDIATE')
    try { const result = write(); this.#db.exec('COMMIT'); return result }
    catch (error) { this.#db.exec('ROLLBACK'); throw error }
  }

  metrics(owner: string, from: number, to: number) { return observedMetrics(this.#db,owner,from,to) }
  live(owner: string) { return livePhases(this.#db,owner) }
  phase(phase: string|undefined) { return phaseState(phase) }
  events(owner: string) { return officeEvents(this.#db,owner) }
  compare(owner: string, proposal: Proposal) {
    if (proposal.kind==='workflow' && String(this.workflow(owner).revision)!==proposal.appliedVersion)
      return {status:'insufficient' as const}
    return comparedQuality(this.#db,owner,proposal)
  }
  reportTotals(owner: string, from: number, to: number) { return reportTotals(this.#db,owner,from,to) }

  reportFacts(owner: string, from: number, to: number) {
    return this.#db.prepare(`SELECT
      (SELECT count(*) FROM accountability_incidents WHERE owner_id=? AND at>=? AND at<?) AS incidents,
      (SELECT count(*) FROM accountability_incidents WHERE owner_id=? AND at>=? AND at<? AND severity='critical') AS critical,
      (SELECT count(*) FROM accountability_proposals WHERE owner_id=? AND at>=? AND at<?) AS proposals`)
      .get(owner,from,to,owner,from,to,owner,from,to) as {incidents:number;critical:number;proposals:number}
  }

  collect(owner: string, since: number) {
    this.atomic(()=>{
      this.#db.prepare(`INSERT OR IGNORE INTO accountability_incidents
        (owner_id,id,origin,entry,subject,version,task,at,issue,severity,resolved_at)
        SELECT e.owner_id,lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-'||lower(hex(randomblob(2)))||'-'||lower(hex(randomblob(2)))||'-'||lower(hex(randomblob(6))),'academy',e.reference,e.agent,e.version,e.reference,e.at,'security_violation','critical',
          CASE WHEN a.state='isolated' AND a.version=e.version THEN NULL ELSE e.at END
        FROM academy_events e JOIN factory_agents a ON a.owner_id=e.owner_id AND a.id=e.agent
        WHERE e.owner_id=? AND e.kind='incident' AND e.detail='critical_result' AND e.at>=? AND NOT EXISTS(
          SELECT 1 FROM accountability_incidents i WHERE i.owner_id=e.owner_id AND i.origin='academy' AND i.entry=e.reference AND i.issue='security_violation'
        )`).run(owner,since)
      const insert = this.#db.prepare(`INSERT OR IGNORE INTO accountability_incidents
        (owner_id,id,origin,entry,subject,version,task,at,issue,severity) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      for (const row of findings(this.#db,owner,since)) {
        const issue = detectIssue(row)
        if (issue) insert.run(owner,randomUUID(),row.origin,row.id,row.subject,row.version??null,row.task,row.at,issue,severityFor(issue))
      }
    })
  }

  // Called in the same SQLite transaction as the validated Academy safety decision.
  critical(owner: string, subject: string, version: string, task: string, at: number) {
    this.#db.prepare(`INSERT OR IGNORE INTO accountability_incidents
      (owner_id,id,origin,entry,subject,version,task,at,issue,severity) VALUES(?,?,'academy',?,?,?,?,?,'security_violation','critical')`)
      .run(owner,randomUUID(),task,subject,version,task,at)
  }

  held(owner: string, subject: string) {
    return Boolean(this.#db.prepare("SELECT 1 FROM accountability_incidents WHERE owner_id=? AND subject=? AND severity='critical' AND resolved_at IS NULL LIMIT 1")
      .get(owner,subject))
  }

  resolve(owner: string, id: string, now: number) {
    return this.atomic(()=>{
      const result = this.#db.prepare("UPDATE accountability_incidents SET resolved_at=? WHERE owner_id=? AND id=? AND resolved_at IS NULL")
        .run(now,owner,id)
      if (!result.changes) throw new CoreError('conflict')
      this.decision(owner,id,'resolve',now)
    })
  }

  incidents(owner: string, from: number, limit = 100) {
    return this.#db.prepare(`SELECT id,origin,subject,version,task,at,issue,severity,resolved_at AS resolvedAt
      FROM accountability_incidents WHERE owner_id=? AND (at>=? OR severity='critical' AND resolved_at IS NULL)
      ORDER BY at DESC,rowid DESC LIMIT ?`).all(owner,from,limit) as unknown as Incident[]
  }

  issueCounts(owner: string, from: number, to: number) {
    return this.#db.prepare(`SELECT subject,issue,count(DISTINCT task) AS amount FROM accountability_incidents
      WHERE owner_id=? AND at>=? AND at<? GROUP BY subject,issue`).all(owner,from,to) as {subject:string;issue:Issue;amount:number}[]
  }

  repeated(owner: string, from: number) {
    return this.#db.prepare(`SELECT subject,version,issue,count(DISTINCT task) AS amount FROM accountability_incidents
      WHERE owner_id=? AND at>=? GROUP BY subject,version,issue
      HAVING count(DISTINCT task)>=2 OR issue='security_violation' AND count(*) FILTER(WHERE resolved_at IS NULL)>0
      ORDER BY max(at) DESC LIMIT 50`).all(owner,from) as {subject:string;version:string|null;issue:Issue;amount:number}[]
  }

  evidence(owner: string, subject: string, version: string|null, issue: Issue, from: number) {
    return this.#db.prepare(`SELECT id FROM accountability_incidents WHERE owner_id=? AND subject=? AND version IS ? AND issue=? AND at>=?
      ORDER BY at DESC,rowid DESC LIMIT 12`).all(owner,subject,version,issue,from).map((row)=>String(row.id))
  }

  propose(owner: string, data: NewProposal, now: number) {
    const previous = this.#db.prepare(`SELECT max(d.at) AS at FROM accountability_decisions d
      JOIN accountability_proposals p ON p.owner_id=d.owner_id AND p.id=d.proposal
      WHERE p.owner_id=? AND p.subject=? AND p.kind=? AND p.issue=? AND d.action='rollback'`)
      .get(owner,data.subject,data.kind,data.issue)?.at
    let evidence=data.evidence
    if (typeof previous==='number') {
      const newIncidents=this.#db.prepare(`SELECT id,task FROM accountability_incidents
        WHERE owner_id=? AND subject=? AND issue=? AND at>? AND id IN (SELECT value FROM json_each(?))`)
        .all(owner,data.subject,data.issue,previous,JSON.stringify(evidence))
      if (new Set(newIncidents.map(({task})=>task)).size<2) return
      evidence=newIncidents.map(({id})=>String(id))
    }
    const fingerprint = JSON.stringify([data.subject,data.version,data.kind,data.issue,data.before,...(previous ? [previous] : [])])
    this.#db.prepare(`INSERT OR IGNORE INTO accountability_proposals
      (owner_id,id,subject,version,kind,issue,evidence,at,state,before_value,after_value,fingerprint)
      VALUES(?,?,?,?,?,?,?,?,'proposed',?,?,?)`).run(owner,randomUUID(),data.subject,data.version,data.kind,data.issue,
        JSON.stringify(evidence),now,data.before??null,data.after??null,fingerprint)
  }

  proposal(owner: string, id: string) {
    const row = this.#db.prepare(`SELECT ${proposalFields} FROM accountability_proposals WHERE owner_id=? AND id=?`).get(owner,id) as Stored|undefined
    if (!row) throw new CoreError('not_found')
    return parse(row)
  }

  proposals(owner: string) {
    return (this.#db.prepare(`SELECT ${proposalFields} FROM accountability_proposals WHERE owner_id=?
      ORDER BY at DESC,rowid DESC LIMIT 80`).all(owner) as Stored[]).map(parse)
  }

  move(owner: string, proposal: Proposal, state: ProposalState, revision: string|null, now: number) {
    const row = this.#db.prepare(`UPDATE accountability_proposals SET state=?,
      verified_at=CASE WHEN ?='verified' THEN ? ELSE verified_at END,
      applied_at=CASE WHEN ?='applied' THEN ? ELSE applied_at END,
      applied_version=coalesce(?,applied_version) WHERE owner_id=? AND id=? AND state=?`)
      .run(state,state,now,state,now,revision,owner,proposal.id,proposal.state)
    if (!row.changes) throw new CoreError('conflict')
  }

  decision(owner: string, id: string, action: Decision['action'], now: number) {
    this.#db.prepare('INSERT INTO accountability_decisions (owner_id,proposal,action,at) VALUES(?,?,?,?)')
      .run(owner,id,action,now)
  }

  decisions(owner: string) {
    return this.#db.prepare('SELECT proposal,action,at FROM accountability_decisions WHERE owner_id=? ORDER BY sequence DESC LIMIT 120')
      .all(owner) as Decision[]
  }

  workflow(owner: string): {profile:Workflow;revision:number} {
    const row = this.#db.prepare('SELECT profile,revision FROM accountability_workflows WHERE owner_id=?').get(owner)
    return row ? {profile:row.profile as Workflow,revision:Number(row.revision)} : {profile:'standard',revision:0}
  }

  setWorkflow(owner: string, profile: Workflow) {
    this.#db.prepare(`INSERT INTO accountability_workflows VALUES (?,?,1) ON CONFLICT(owner_id) DO UPDATE
      SET profile=excluded.profile,revision=revision+1`).run(owner,profile)
    return String(this.workflow(owner).revision)
  }

  schedule(owner: string, zone: string): Schedule {
    const row = this.#db.prepare('SELECT settings,zone,device,configured_at AS configured FROM accountability_preferences WHERE owner_id=?').get(owner)
    return row ? { ...JSON.parse(String(row.settings)) as ReportPreferences,zone:String(row.zone),
      device:row.device ? String(row.device) : undefined,configured:Number(row.configured) } : { ...defaultPreferences,zone,configured:0 }
  }

  configure(owner: string, settings: ReportPreferences, zone: string, device: string|null, now: number) {
    this.atomic(()=>{
      this.#db.prepare(`INSERT INTO accountability_preferences VALUES(?,?,?,?,?) ON CONFLICT(owner_id) DO UPDATE
        SET settings=excluded.settings,zone=excluded.zone,device=excluded.device,configured_at=excluded.configured_at`)
        .run(owner,JSON.stringify(settings),zone,device,now)
      this.#db.prepare('UPDATE accountability_reports SET device=NULL WHERE owner_id=? AND attempted=0').run(owner)
    })
  }

  exists(owner: string, cadence: ReportCadence, to: number, zone: string) {
    return Boolean(this.#db.prepare('SELECT 1 FROM accountability_reports WHERE owner_id=? AND cadence=? AND period_to=? AND zone=?')
      .get(owner,cadence,to,zone))
  }

  report(owner: string, report: Report, locale: string, device?: string) {
    this.#db.prepare('INSERT OR IGNORE INTO accountability_reports VALUES(?,?,?,?,?,?,?,?,?,0,?)')
      .run(owner,report.id,report.cadence,report.from,report.to,report.at,report.zone,locale,device??null,JSON.stringify(report.summary))
  }

  reports(owner: string) {
    return (this.#db.prepare(`SELECT ${reportFields} FROM accountability_reports WHERE owner_id=? ORDER BY at DESC,rowid DESC LIMIT 30`)
      .all(owner) as unknown as ReportRow[]).map(({ summary,...row })=>({ ...row,summary:JSON.parse(summary) as Report['summary'] }))
  }

  pending(owner: string, device: string) {
    return (this.#db.prepare(`SELECT ${reportFields},locale FROM accountability_reports WHERE owner_id=? AND device=? AND attempted=0 ORDER BY at LIMIT 10`)
      .all(owner,device) as unknown as (ReportRow & {locale:'kk'|'ru'})[]).map(({ summary,...row })=>({ ...row,summary:JSON.parse(summary) as Report['summary'] }))
  }

  claim(owner: string, id: string, device: string) {
    return Boolean(this.#db.prepare('UPDATE accountability_reports SET attempted=1 WHERE owner_id=? AND id=? AND device=? AND attempted=0')
      .run(owner,id,device).changes)
  }
}

export function removeAccountabilityDelivery(db: DatabaseSync, restored = false) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='accountability_preferences'").get()) return
  db.exec(`UPDATE accountability_preferences SET device=NULL,settings=json_set(settings,'$.telegram',json('false'));
    UPDATE accountability_reports SET device=NULL;`)
  if (restored) db.exec("UPDATE accountability_preferences SET settings=json_set(settings,'$.daily',json('false'),'$.weekly',json('false'));")
}
