import { randomUUID } from 'node:crypto'
import { isProviderRequestId } from './providers/model.ts'
import type { DatabaseSync } from 'node:sqlite'
import { MAX_BUDGET_CENTS, type BudgetLimit, type Limits, type PendingCharge, type Spending, type Usage, type UsageReport } from '../shared/protocol.ts'
import type { ChargeStage, VoiceReport } from '../shared/voice.ts'
import { CoreError } from './errors.ts'
import { NANOS_PER_CENT } from './tariffs.ts'
import { braveChargeModel } from './internet/tariffs.ts'

export const billingMigration = `
  CREATE TABLE usage_limits (
    owner_id TEXT PRIMARY KEY,
    request_cents INTEGER NOT NULL,
    day_cents INTEGER NOT NULL,
    month_cents INTEGER NOT NULL
  );
  CREATE TABLE model_charges (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    model TEXT NOT NULL,
    tariff_version TEXT NOT NULL,
    opened_at INTEGER NOT NULL,
    reserved_nanos INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','unconfirmed','settled','reconciled','released')),
    cost_nanos INTEGER,
    input_tokens INTEGER,
    cached_tokens INTEGER,
    cache_write_30m INTEGER,
    cache_write_12h INTEGER,
    output_tokens INTEGER,
    reasoning_tokens INTEGER,
    reconciled_at INTEGER,
    provider_request_id TEXT,
    UNIQUE(conversation_id, turn_id)
  );
  CREATE INDEX charges_owner_period ON model_charges(owner_id, opened_at);
  CREATE INDEX charges_owner_pending ON model_charges(owner_id, state);
`

const defaults: Limits = { requestCents: 5, dayCents: 100, monthCents: 500 }

export type Reservation = { model: string; tariffVersion: string; maxNanos: number; openedAt: number; stage?: ChargeStage; group?: string }
export type Settlement = { costNanos: number; usage?: Usage } | 'unconfirmed' | 'released'

function utcBounds(now: number) {
  const date = new Date(now)
  return { day: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
    month: Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) }
}

export function validLimits(value: Record<string, unknown>): value is Record<string, unknown> & Limits {
  return [value.requestCents, value.dayCents, value.monthCents].every(
    (amount) => typeof amount === 'number' && Number.isInteger(amount) && amount >= 0 && amount <= MAX_BUDGET_CENTS,
  )
}

type UsageRow = Usage & { costNanos: number | null; model: string }
const usageFields = `
  input_tokens AS input, cached_tokens AS cached, cache_write_30m AS cacheWrite30m,
  cache_write_12h AS cacheWrite12h, output_tokens AS output, reasoning_tokens AS reasoning
`

export class Billing {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
  }

  #limits(owner: string): Limits {
    return this.#db.prepare(`SELECT request_cents AS requestCents, day_cents AS dayCents,
      month_cents AS monthCents FROM usage_limits WHERE owner_id = ?`).get(owner) as Limits | undefined ?? defaults
  }

  setLimits(owner: string, { requestCents, dayCents, monthCents }: Limits) {
    this.#db.prepare(`INSERT INTO usage_limits VALUES (?, ?, ?, ?)
      ON CONFLICT(owner_id) DO UPDATE SET request_cents = excluded.request_cents,
      day_cents = excluded.day_cents, month_cents = excluded.month_cents`).run(owner, requestCents, dayCents, monthCents)
  }

  #pendingNanos(owner: string) {
    return this.#db.prepare(`SELECT coalesce(sum(reserved_nanos), 0) AS amount FROM model_charges
      WHERE owner_id = ? AND state IN ('reserved', 'unconfirmed')`).get(owner)?.amount as number
  }

  #spending(owner: string, since: number): Spending {
    const row = this.#db.prepare(`SELECT coalesce(sum(cost_nanos), 0) AS costNanos,
      coalesce(sum(input_tokens), 0) AS input, coalesce(sum(cached_tokens), 0) AS cached,
      coalesce(sum(cache_write_30m), 0) AS cacheWrite30m, coalesce(sum(cache_write_12h), 0) AS cacheWrite12h,
      coalesce(sum(output_tokens), 0) AS output, coalesce(sum(reasoning_tokens), 0) AS reasoning
      FROM model_charges WHERE owner_id = ? AND opened_at >= ? AND state IN ('settled', 'reconciled')`)
      .get(owner, since) as Usage & { costNanos: number }
    const { costNanos, ...usage } = row
    return { costNanos, usage }
  }

  allowances(owner: string, now: number, group?: string): Record<BudgetLimit['scope'], number> {
    const limits = this.#limits(owner)
    const { day, month } = utcBounds(now)
    const pending = this.#pendingNanos(owner)
    const groupTotal = group ? this.#db.prepare(`SELECT coalesce(sum(
        CASE WHEN state IN ('reserved', 'unconfirmed') THEN reserved_nanos ELSE cost_nanos END
      ), 0) AS amount FROM model_charges WHERE owner_id = ? AND coalesce(group_id, turn_id) = ?`)
      .get(owner, group)?.amount as number : 0
    return {
      request: limits.requestCents * NANOS_PER_CENT - groupTotal,
      day: limits.dayCents * NANOS_PER_CENT - pending - this.#spending(owner, day).costNanos,
      month: limits.monthCents * NANOS_PER_CENT - pending - this.#spending(owner, month).costNanos,
    }
  }

  unconfirmedInGroup(owner:string,group:string) {
    return Boolean(this.#db.prepare("SELECT 1 FROM model_charges WHERE owner_id=? AND coalesce(group_id,turn_id)=? AND state='unconfirmed' LIMIT 1").get(owner,group))
  }

  check(owner: string, amount: number, now: number, group?: string, stage: BudgetLimit['stage'] = 'text') {
    if (this.recoveryStatus()) throw new CoreError('backup_finance')
    const allowances = this.allowances(owner, now, group)
    for (const scope of ['request', 'day', 'month'] as const) {
      if (amount > allowances[scope]) throw new CoreError('budget_limit', {
        stage, scope, requiredNanos: amount, availableNanos: Math.max(0, allowances[scope]),
      })
    }
  }

  recoveryStatus() {
    return this.#db.prepare('SELECT archived_at AS archivedAt, restored_at AS restoredAt FROM recovery_finance WHERE singleton = 1')
      .get() as { archivedAt: number; restoredAt: number } | undefined
  }

  reconcileRecovery(owner: string, costNanos: unknown, confirmed: unknown) {
    if (confirmed !== true || typeof costNanos !== 'number' || !Number.isSafeInteger(costNanos) || costNanos < 0) {
      throw new CoreError('invalid_request')
    }
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      if (!this.recoveryStatus()) throw new CoreError('conflict')
      if (this.#db.prepare(`SELECT 1 FROM model_charges WHERE owner_id = ? AND state IN ('reserved', 'unconfirmed') LIMIT 1`)
        .get(owner)) throw new CoreError('backup_finance')
      const operation = randomUUID()
      const now = Date.now()
      this.#db.prepare(`INSERT INTO model_charges
        (id, owner_id, conversation_id, turn_id, model, tariff_version, opened_at, reserved_nanos, state, cost_nanos, reconciled_at)
        VALUES (?, ?, ?, ?, 'recovery-adjustment', 'recovery-v1', ?, 0, 'reconciled', ?, ?)`)
        .run(operation, owner, operation, operation, now, costNanos, now)
      this.#db.exec('DELETE FROM recovery_finance; COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  reserve(owner: string, conversationId: string, turnId: string, reservation: Reservation) {
    if (!this.#db.isTransaction) throw new Error('reserve_requires_transaction')
    const { model, tariffVersion, maxNanos, openedAt, stage = 'text', group } = reservation
    this.check(owner, maxNanos, openedAt, group, model === braveChargeModel ? 'search' : stage)
    const id = randomUUID()
    this.#db.prepare(`INSERT INTO model_charges
      (id, owner_id, conversation_id, turn_id, model, tariff_version, opened_at, reserved_nanos, state, stage, group_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`)
      .run(id, owner, conversationId, turnId, model, tariffVersion, openedAt, maxNanos, stage, group ?? null)
    return id
  }

  noteRequest(id: string, providerRequestId: string) {
    if (!isProviderRequestId(providerRequestId)) return
    this.#db.prepare("UPDATE model_charges SET provider_request_id = ? WHERE id = ? AND state = 'reserved'")
      .run(providerRequestId, id)
  }

  finish(conversationId: string, turnId: string, settlement: Settlement) {
    if (typeof settlement === 'string') {
      this.#db.prepare(`UPDATE model_charges SET state = ?, cost_nanos = ?
        WHERE conversation_id = ? AND turn_id = ? AND state = 'reserved'`)
        .run(settlement, settlement === 'released' ? 0 : null, conversationId, turnId)
      return
    }
    const { costNanos, usage } = settlement
    this.#db.prepare(`UPDATE model_charges SET state = 'settled', cost_nanos = ?, input_tokens = ?,
      cached_tokens = ?, cache_write_30m = ?, cache_write_12h = ?, output_tokens = ?, reasoning_tokens = ?
      WHERE conversation_id = ? AND turn_id = ? AND state = 'reserved'`)
      .run(costNanos, usage?.input ?? null, usage?.cached ?? null, usage?.cacheWrite30m ?? null,
        usage?.cacheWrite12h ?? null, usage?.output ?? null, usage?.reasoning ?? null,
        conversationId, turnId)
  }

  recoverInterrupted() {
    this.#db.exec("UPDATE model_charges SET state = 'unconfirmed' WHERE state = 'reserved'")
  }

  reconcile(owner: string, id: string, costNanos: number) {
    if (!Number.isSafeInteger(costNanos) || costNanos < 0 || costNanos > MAX_BUDGET_CENTS * NANOS_PER_CENT) {
      throw new CoreError('invalid_request')
    }
    const { changes } = this.#db.prepare(`UPDATE model_charges SET state = 'reconciled', cost_nanos = ?, reconciled_at = ?
      WHERE owner_id = ? AND id = ? AND state = 'unconfirmed'`).run(costNanos, Date.now(), owner, id)
    if (changes !== 1) throw new CoreError('not_found')
  }

  voiceCosts(owner: string, now = Date.now()): VoiceReport['costs'] {
    const { day, month } = utcBounds(now)
    const groups = this.#db.prepare(`SELECT stage,
      coalesce(sum(CASE WHEN opened_at >= ? THEN cost_nanos END), 0) AS day,
      coalesce(sum(CASE WHEN opened_at >= ? THEN cost_nanos END), 0) AS month,
      coalesce(sum(CASE WHEN state = 'reconciled' AND opened_at >= ? THEN cost_nanos END), 0) AS confirmedDay,
      coalesce(sum(CASE WHEN state = 'reconciled' AND opened_at >= ? THEN cost_nanos END), 0) AS confirmedMonth,
      coalesce(sum(CASE WHEN state IN ('reserved', 'unconfirmed') THEN reserved_nanos END), 0) AS reserved
      FROM model_charges WHERE owner_id = ? AND model <> ? GROUP BY stage`).all(day, month, day, month, owner, braveChargeModel)
    const zero = { day: 0, month: 0, reserved: 0, confirmedDay: 0, confirmedMonth: 0, estimatedDay: 0, estimatedMonth: 0 }
    const costs: VoiceReport['costs'] = { text: zero, stt: zero, tts: zero }
    for (const row of groups) {
      const stage = row.stage as ChargeStage
      const day = Number(row.day)
      const month = Number(row.month)
      const confirmedDay = Number(row.confirmedDay)
      const confirmedMonth = Number(row.confirmedMonth)
      costs[stage] = { day, month, reserved: Number(row.reserved), confirmedDay, confirmedMonth,
        estimatedDay: day - confirmedDay, estimatedMonth: month - confirmedMonth }
    }
    return costs
  }

  searchCosts(owner: string, now = Date.now()) {
    const { day, month } = utcBounds(now)
    return this.#db.prepare(`SELECT
      coalesce(sum(CASE WHEN opened_at >= ? THEN cost_nanos END), 0) AS day,
      coalesce(sum(CASE WHEN opened_at >= ? THEN cost_nanos END), 0) AS month,
      coalesce(sum(CASE WHEN state IN ('reserved','unconfirmed') THEN reserved_nanos END), 0) AS reserved
      FROM model_charges WHERE owner_id = ? AND model = ?`).get(day, month, owner, braveChargeModel) as { day: number; month: number; reserved: number }
  }

  report(owner: string, now = Date.now()): UsageReport {
    const limits = this.#limits(owner)
    const bounds = utcBounds(now)
    const day = this.#spending(owner, bounds.day)
    const month = this.#spending(owner, bounds.month)
    const pendingNanos = this.#pendingNanos(owner)
    const unknown = this.#db.prepare(`SELECT coalesce(sum(reserved_nanos),0) AS amount,count(*) AS count
      FROM model_charges WHERE owner_id=? AND state='unconfirmed'`).get(owner)
    const unconfirmedReserveNanos=Number(unknown?.amount ?? 0)
    const pending = this.#db.prepare(`SELECT id, model, opened_at AS openedAt, reserved_nanos AS reservedNanos,
      provider_request_id AS providerRequestId,tariff_version AS tariffVersion,
      CASE WHEN model=? THEN 'search' ELSE coalesce(stage,'text') END AS stage
      FROM model_charges WHERE owner_id = ? AND state = 'unconfirmed' ORDER BY opened_at, rowid LIMIT 20`)
      .all(braveChargeModel,owner) as PendingCharge[]
    const last = this.#db.prepare(`SELECT model, cost_nanos AS costNanos, ${usageFields} FROM model_charges
      WHERE owner_id = ? ORDER BY opened_at DESC, rowid DESC LIMIT 1`).get(owner) as UsageRow | undefined
    const remainingNanos = this.recoveryStatus() ? 0 : Math.max(0, Math.min(limits.dayCents * NANOS_PER_CENT - day.costNanos,
      limits.monthCents * NANOS_PER_CENT - month.costNanos) - pendingNanos)
    const latest = last ? { model: last.model, costNanos: last.costNanos, usage: last.input === null ? null : {
      input: last.input, cached: last.cached, cacheWrite30m: last.cacheWrite30m, cacheWrite12h: last.cacheWrite12h,
      output: last.output, reasoning: last.reasoning,
    } } : null
    return { limits,day,month,pendingNanos,activeReserveNanos:pendingNanos-unconfirmedReserveNanos,unconfirmedReserveNanos,
      unconfirmedReserveCount:Number(unknown?.count ?? 0),pending,remainingNanos,last:latest }
  }
}
