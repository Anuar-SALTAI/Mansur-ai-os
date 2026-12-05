import { randomUUID, createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentCost, AgentEvidence, AgentRole } from '../../shared/agents.ts'
import type { RunState, Schedule, ScheduleConfig, ScheduleNotice, ScheduleRun } from '../../shared/autonomy.ts'
import type { InternetMode, InternetProvider } from '../../shared/internet.ts'
import type { ErrorCode } from '../../shared/protocol.ts'
import { CoreError } from '../errors.ts'
import { NANOS_PER_CENT } from '../tariffs.ts'
import { advance, minute } from './calendar.ts'

export const autonomyMigration = `
  ALTER TABLE turns ADD COLUMN schedule_draft TEXT;
  CREATE TABLE autonomy_schedules (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, revision INTEGER NOT NULL,
    state TEXT NOT NULL, config TEXT NOT NULL, grant TEXT NOT NULL, zone TEXT NOT NULL, next_at INTEGER,
    expires_at INTEGER NOT NULL, priority INTEGER NOT NULL, problem TEXT);
  CREATE INDEX autonomy_due ON autonomy_schedules(state, next_at);
  CREATE TABLE autonomy_runs (id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES autonomy_schedules(id),
    revision INTEGER NOT NULL, goal TEXT NOT NULL, due_at INTEGER NOT NULL, ended_at INTEGER, state TEXT NOT NULL,
    missed INTEGER NOT NULL DEFAULT 0, problem TEXT, UNIQUE(schedule_id, due_at));
  CREATE INDEX autonomy_queue ON autonomy_runs(state, due_at);
  CREATE TABLE autonomy_observations (schedule_id TEXT NOT NULL REFERENCES autonomy_schedules(id), url TEXT NOT NULL,
    digest TEXT, matched INTEGER NOT NULL, available INTEGER NOT NULL, checked_at INTEGER NOT NULL, run_id TEXT NOT NULL, PRIMARY KEY(schedule_id,url));
  CREATE TABLE autonomy_notices (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES autonomy_runs(id),
    kind TEXT NOT NULL, at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0, urls TEXT NOT NULL, UNIQUE(run_id, kind));
`

export type ScheduleGrant = {
  roles: Record<AgentRole, { revision: number; version: string }>
  internet?: { mode: InternetMode; provider: InternetProvider }
}
type ScheduleRow = Pick<Schedule, 'id' | 'state' | 'revision' | 'zone' | 'nextAt' | 'expiresAt'> & {
  config: string; grant: string; problem: ErrorCode | null
}
type Scheduled = ScheduleConfig & Omit<ScheduleRow, 'config' | 'grant'> & { grant: ScheduleGrant }
type RunRow = Pick<ScheduleRun, 'id' | 'schedule' | 'goal' | 'state' | 'scheduledAt' | 'missed'> & {
  revision: number; endedAt: number | null; problem: ErrorCode | null
}
const scheduleFields = 'id,state,revision,zone,next_at AS nextAt,expires_at AS expiresAt,config,grant,problem'
const runFields = 'r.id,r.schedule_id AS schedule,r.goal,r.state,r.due_at AS scheduledAt,r.ended_at AS endedAt,r.missed,r.problem,r.revision'
const waiting = 5 * minute

function rowConfig({ config, grant, ...row }: ScheduleRow): Scheduled {
  return { ...JSON.parse(config) as ScheduleConfig, ...row, grant: JSON.parse(grant) as ScheduleGrant }
}

export class AutonomyStore {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) { this.#db = db }

  #atomic<T>(write: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  schedule(owner: string, id: string) {
    const row = this.#db.prepare(`SELECT ${scheduleFields} FROM autonomy_schedules WHERE id=? AND owner_id=? AND state!='deleted'`)
      .get(id, owner) as ScheduleRow | undefined
    return row && rowConfig(row)
  }

  save(owner: string, id: string, config: ScheduleConfig, grant: ScheduleGrant, next: number, expires: number, zone: string, now: number, revision?: number) {
    this.#atomic(() => {
      const previous = this.schedule(owner, id)
      if ((!previous && revision !== undefined) || (previous && previous.revision !== revision)) throw new CoreError('conflict')
      if (previous) {
        if (this.#db.prepare("SELECT 1 FROM autonomy_runs WHERE schedule_id=? AND state='running'").get(id)) throw new CoreError('busy')
        if (this.cost(owner, id).held) throw new CoreError('backup_finance')
        this.#closeQueued(id, now, 'cancelled')
        if (config.sources.join('\n') !== previous.sources.join('\n') || config.condition !== previous.condition) {
          this.#db.prepare('DELETE FROM autonomy_observations WHERE schedule_id=?').run(id)
        }
        this.#db.prepare(`UPDATE autonomy_schedules SET revision=revision+1,state='active',config=?,grant=?,zone=?,
          next_at=?,expires_at=?,priority=?,problem=NULL WHERE id=?`)
          .run(JSON.stringify(config), JSON.stringify(grant), zone, next, expires, config.priority, id)
      } else {
        const count = this.#db.prepare("SELECT count(*) AS n FROM autonomy_schedules WHERE owner_id=? AND state!='deleted'").get(owner)?.n as number
        if (count >= 50) throw new CoreError('response_limit')
        this.#db.prepare("INSERT INTO autonomy_schedules VALUES (?,?,1,'active',?,?,?,?,?,?,NULL)")
          .run(id, owner, JSON.stringify(config), JSON.stringify(grant), zone, next, expires, config.priority)
      }
    })
  }

  #closeQueued(id: string, now: number, state: 'cancelled' | 'missed') {
    const changed = this.#db.prepare(`UPDATE autonomy_runs SET state=?,ended_at=?,missed=? WHERE schedule_id=? AND state='queued'
      RETURNING id`).all(state, now, +(state === 'missed'), id)
    if (state === 'missed') for (const row of changed) this.#notice(String(row.id), 'missed', now)
  }

  disable(owner: string, id: string, state: 'paused' | 'deleted', now: number, problem?: ErrorCode) {
    this.#atomic(() => {
      if (!this.schedule(owner, id)) throw new CoreError('not_found')
      this.#db.prepare('UPDATE autonomy_schedules SET revision=revision+1,state=?,problem=? WHERE id=?')
        .run(state, problem ?? null, id)
      this.#closeQueued(id, now, 'cancelled')
      if (state === 'deleted') this.#db.prepare('DELETE FROM autonomy_observations WHERE schedule_id=?').run(id)
    })
  }

  #notice(run: string, kind: ScheduleNotice['kind'], now: number, sources: string[] = []) {
    this.#db.prepare('INSERT OR IGNORE INTO autonomy_notices (run_id,kind,at,urls) VALUES (?,?,?,?)')
      .run(run, kind, now, JSON.stringify(sources))
  }

  due(owner: string, now: number, zone: string, startup = false) {
    this.#atomic(() => {
      if (startup) {
        for (const row of this.#db.prepare(`SELECT id FROM autonomy_schedules WHERE owner_id=?`).all(owner))
          this.#closeQueued(String(row.id), now, 'missed')
      }
      const due = this.#db.prepare(`SELECT ${scheduleFields} FROM autonomy_schedules WHERE owner_id=? AND state='active'
        AND next_at<=? ORDER BY priority DESC,next_at`).all(owner, now) as ScheduleRow[]
      for (const raw of due) {
        const schedule = rowConfig(raw)
        const at = schedule.nextAt!
        const paused = schedule.zone !== zone
        const missed = startup || paused || now - at >= waiting || now > schedule.expiresAt
        const { nextAt, occurrences } = advance(schedule, at, missed ? now : at)
        const id = randomUUID()
        const result = this.#db.prepare(`INSERT OR IGNORE INTO autonomy_runs
          (id,schedule_id,revision,goal,due_at,ended_at,state,missed) VALUES (?,?,?,?,?,?,?,?)`)
          .run(id, schedule.id, schedule.revision, schedule.goal, at, missed ? now : null, missed ? 'missed' : 'queued', missed ? occurrences : 0)
        if (result.changes && missed) this.#notice(id, 'missed', now)
        this.#db.prepare("UPDATE autonomy_schedules SET next_at=?, state=CASE WHEN ? THEN 'paused' ELSE state END, problem=? WHERE id=?")
          .run(nextAt, +paused, paused ? 'conflict' : null, schedule.id)
      }
      const stale = this.#db.prepare(`UPDATE autonomy_runs SET state='missed',ended_at=?,missed=1
        WHERE state='queued' AND schedule_id IN (SELECT id FROM autonomy_schedules WHERE owner_id=?)
          AND due_at<=? RETURNING id`).all(now, owner, now - waiting)
      for (const row of stale) this.#notice(String(row.id), 'missed', now)
      this.#db.prepare(`UPDATE autonomy_schedules SET state='finished' WHERE owner_id=? AND state='active' AND next_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM autonomy_runs r WHERE r.schedule_id=autonomy_schedules.id AND r.state IN ('queued','running'))`).run(owner)
    })
  }

  claim(owner: string) {
    return this.#atomic(() => {
      if (this.#db.prepare("SELECT 1 FROM autonomy_runs r JOIN autonomy_schedules s ON s.id=r.schedule_id WHERE s.owner_id=? AND r.state='running'").get(owner)) return
      const row = this.#db.prepare(`SELECT ${runFields} FROM autonomy_runs r JOIN autonomy_schedules s ON r.schedule_id=s.id
        WHERE s.owner_id=? AND s.state='active' AND r.revision=s.revision AND r.state='queued'
        ORDER BY s.priority DESC,r.due_at,r.id LIMIT 1`).get(owner) as RunRow | undefined
      if (!row) return
      this.#db.prepare("UPDATE autonomy_runs SET state='running' WHERE id=? AND state='queued'").run(row.id)
      return row
    })
  }

  requeue(id: string) {
    this.#db.prepare("UPDATE autonomy_runs SET state='queued' WHERE id=? AND state='running'").run(id)
  }

  running(owner: string) {
    return this.#db.prepare(`SELECT ${runFields} FROM autonomy_runs r JOIN autonomy_schedules s ON r.schedule_id=s.id
      WHERE s.owner_id=? AND r.state='running'`).all(owner) as RunRow[]
  }

  #observe(schedule: Scheduled, run: string, evidence: readonly AgentEvidence[], now: number) {
    const groups = { change: [] as string[], condition: [] as string[], unavailable: [] as string[] }
    for (const url of schedule.sources) {
      const source = evidence.find(({ source }) => source.url === url && source.read)
      const previous = this.#db.prepare('SELECT digest,matched,available FROM autonomy_observations WHERE schedule_id=? AND url=?')
        .get(schedule.id, url)
      if (!source) {
        if (previous?.available !== 0) groups.unavailable.push(url)
        this.#db.prepare(`INSERT INTO autonomy_observations VALUES (?,?,NULL,0,0,?,?)
          ON CONFLICT(schedule_id,url) DO UPDATE SET available=0,checked_at=excluded.checked_at,run_id=excluded.run_id`)
          .run(schedule.id, url, now, run)
        continue
      }
      const text = source.text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim()
      const digest = createHash('sha256').update(text).digest('hex')
      const matched = Boolean(schedule.condition && text.includes(schedule.condition.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ')))
      if (schedule.condition ? matched && !previous?.matched : previous?.digest && previous.digest !== digest)
        groups[schedule.condition ? 'condition' : 'change'].push(url)
      this.#db.prepare(`INSERT INTO autonomy_observations VALUES (?,?,?,?,1,?,?)
        ON CONFLICT(schedule_id,url) DO UPDATE SET digest=excluded.digest,matched=excluded.matched,available=1,checked_at=excluded.checked_at,run_id=excluded.run_id`)
        .run(schedule.id, url, digest, +matched, now, run)
    }
    for (const [kind, urls] of Object.entries(groups)) if (urls.length)
      this.#notice(run, kind as keyof typeof groups, now, urls)
  }

  conclude(owner: string, row: RunRow, now: number, state: Exclude<RunState, 'running' | 'queued'>, problem?: ErrorCode,
    evidence?: readonly AgentEvidence[], pause = false) {
    this.#atomic(() => {
      const updated = this.#db.prepare("UPDATE autonomy_runs SET ended_at=?,state=?,problem=? WHERE id=? AND state='running'")
        .run(now, state, problem ?? null, row.id)
      if (!updated.changes) return
      const schedule = this.schedule(owner, row.schedule)
      if (pause && schedule?.revision === row.revision) {
        this.#db.prepare("UPDATE autonomy_schedules SET state='paused',problem=? WHERE id=?").run(problem ?? null, row.schedule)
        this.#closeQueued(row.schedule, now, 'cancelled')
      }
      if (state === 'completed') {
        if (evidence && schedule?.revision === row.revision && schedule.sources.length) this.#observe(schedule, row.id, evidence, now)
        else this.#notice(row.id, 'report', now)
      } else {
        this.#notice(row.id, state === 'missed' ? 'missed' : 'failed', now)
      }
    })
  }

  cost(owner: string, schedule: string, run?: string): AgentCost {
    return this.#db.prepare(`SELECT coalesce(sum(CASE WHEN c.state IN ('settled','reconciled') THEN c.cost_nanos END),0) AS spent,
      coalesce(sum(CASE WHEN c.state IN ('reserved','unconfirmed') THEN c.reserved_nanos END),0) AS held
      FROM autonomy_runs r JOIN model_charges c ON c.conversation_id='agent:'||r.id AND c.owner_id=?
      WHERE r.schedule_id=? AND (? IS NULL OR r.id=?)`).get(owner, schedule, run ?? null, run ?? null) as AgentCost
  }

  check(owner: string, schedule: string, totalCents: number, amount: number, stage: 'text' | 'search') {
    const { spent, held } = this.cost(owner, schedule)
    if (amount > totalCents * NANOS_PER_CENT - spent - held) throw new CoreError('budget_limit', {
      scope: 'request', stage, availableNanos: Math.max(0, totalCents * NANOS_PER_CENT - spent - held), requiredNanos: amount,
    })
  }

  #run(owner: string, row: RunRow): ScheduleRun {
    const { revision: _revision, problem, endedAt, ...run } = row
    const task = this.#db.prepare('SELECT id FROM agent_tasks WHERE id=? AND owner_id=?').get(row.id, owner)
    const phase = task ? this.#db.prepare('SELECT role,phase FROM agent_assignments WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(row.id) : undefined
    return { ...run, endedAt: endedAt ?? undefined, problem: problem ?? undefined,
      task: task ? row.id : undefined, ...(phase as Pick<ScheduleRun, 'role' | 'phase'>), cost: this.cost(owner, row.schedule, row.id) }
  }

  detail(owner: string, id: string) {
    const row = this.#db.prepare(`SELECT ${runFields} FROM autonomy_runs r JOIN autonomy_schedules s ON r.schedule_id=s.id
      WHERE s.owner_id=? AND r.id=?`).get(owner, id) as RunRow | undefined
    return row && this.#run(owner, row)
  }

  view(owner: string) {
    const schedules = (this.#db.prepare(`SELECT ${scheduleFields} FROM autonomy_schedules WHERE owner_id=? AND state!='deleted'
      ORDER BY priority DESC, next_at IS NULL, next_at`).all(owner) as ScheduleRow[]).map((row): Schedule => {
        const { grant: _grant, problem, ...schedule } = rowConfig(row)
        return { ...schedule, problem: problem ?? undefined, cost: this.cost(owner, row.id) }
      })
    const runs = (this.#db.prepare(`SELECT ${runFields} FROM autonomy_runs r JOIN autonomy_schedules s ON r.schedule_id=s.id
      WHERE s.owner_id=? ORDER BY r.state NOT IN ('queued','running'),r.due_at DESC LIMIT 40`).all(owner) as RunRow[])
      .map((row) => this.#run(owner, row))
    const notices = this.#db.prepare(`SELECT n.id,n.run_id AS run,r.goal,n.at,n.read,n.kind,n.urls FROM autonomy_notices n
      JOIN autonomy_runs r ON n.run_id=r.id JOIN autonomy_schedules s ON r.schedule_id=s.id WHERE s.owner_id=?
      ORDER BY n.id DESC LIMIT 40`).all(owner).map(({ read, urls, ...rest }) =>
        ({ ...rest, read: read === 1, sources: JSON.parse(String(urls)) } as ScheduleNotice))
    const unread = this.#db.prepare(`SELECT count(*) AS n FROM autonomy_notices n JOIN autonomy_runs r ON n.run_id=r.id
      JOIN autonomy_schedules s ON r.schedule_id=s.id WHERE s.owner_id=? AND n.read=0`).get(owner)?.n as number
    return { schedules, runs, notices, unread }
  }

  readNotices(owner: string) {
    this.#db.prepare(`UPDATE autonomy_notices SET read=1 WHERE read=0 AND run_id IN
      (SELECT r.id FROM autonomy_runs r JOIN autonomy_schedules s ON r.schedule_id=s.id WHERE s.owner_id=?)`).run(owner)
  }
}

export function suspendRestoredSchedules(db: DatabaseSync) {
  db.exec("UPDATE autonomy_schedules SET state='paused',revision=revision+1 WHERE state='active';")
  db.exec("UPDATE autonomy_runs SET state='interrupted' WHERE state='queued';")
}
