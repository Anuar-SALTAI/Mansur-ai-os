import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { TestMemory, tempDirectory } from './fixtures/resources.ts'
import { currentTariff, maximumCost, outputTokenLimit, usageCost } from '../server/tariffs.ts'

const now = Date.UTC(2026, 10, 30, 23, 59)
const later = Date.UTC(2026, 11, 1)
const model = 'gpt-6-luna'

test('tariff version and pricing count cache writes and reasoning without double charging', () => {
  const tariff = currentTariff(model, now)
  assert.ok(tariff)
  assert.equal(tariff.effectiveFrom, '2026-11-30')
  assert.equal(currentTariff(model, now - 86_400_000), undefined)
  assert.equal(currentTariff('__proto__', now), undefined)
  assert.equal(maximumCost(tariff, 100, 4096), 2_073_000)
  assert.equal(outputTokenLimit(tariff, 24_000, 16_384), 16_384)
  assert.equal(outputTokenLimit({ ...tariff, maxOutputTokens: 4096 }, 100, 16_384), 4096)
  assert.equal(outputTokenLimit(tariff, tariff.contextWindow - 1024, 16_384), 1024)
  const usage = { input: 100, cached: 20, cacheWrite30m: 10, cacheWrite12h: 5, output: 40, reasoning: 15 }
  assert.equal(usageCost(tariff, usage, 100, 4096), 29200)
  assert.equal(usageCost(tariff, usage, 99, 4096), undefined)
  assert.equal(usageCost(tariff, usage, 100, 39), undefined)
  assert.equal(usageCost(tariff, { ...usage, reasoning: 41 }, 100, 4096), undefined)
  assert.equal(usageCost(tariff, { ...usage, cached: 99 }, 100, 4096), undefined)
})

test('migration preserves v0.1 history as local, and a reserved turn survives interruption and deletion', () => {
  using directory = tempDirectory('mansur-billing-')
  const path = join(directory.path, 'history.sqlite')
  const localID = randomUUID()
  {
    using legacy = new DatabaseSync(path)
    // A v1 database contains no model or billing columns.
    legacy.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE turns (sequence INTEGER PRIMARY KEY, id TEXT NOT NULL, conversation_id TEXT NOT NULL
        REFERENCES conversations(id) ON DELETE CASCADE, input TEXT NOT NULL, output TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, error TEXT, locale TEXT NOT NULL, persona_version TEXT NOT NULL, UNIQUE(conversation_id, id));
      PRAGMA user_version = 1;
    `)
    legacy.prepare("INSERT INTO conversations VALUES (?, 'local-owner', 'История', 1)").run(localID)
    legacy.prepare("INSERT INTO turns VALUES (1, ?, ?, 'Запрос', 'Ответ', 'completed', NULL, 'ru', 'v1')").run(randomUUID(), localID)
  }
  const owner = 'local-owner'
  const turn = randomUUID()
  let cloudId: string
  let id: string
  {
    using memory = new TestMemory(path)
    assert.equal(memory.detail(owner, localID)?.conversation.model, 'mock')
    assert.equal(memory.detail(owner, localID)?.conversation.cloudTextAllowed, false)
    assert.equal(memory.cloudConsentMode(owner), 'per-message')
    assert.equal(memory.replyProfile(owner), 'standard')
    assert.equal(memory.detail(owner, localID)?.turns[0].continuedFrom, null)
    memory.setReplyProfile(owner, 'deep')
    assert.equal(memory.detail(owner, localID)?.turns[0].output, 'Ответ')
    cloudId = memory.create(owner, model).id
    const reservation = { model, tariffVersion: 'fixture-rate', maxNanos: 7_000_000, openedAt: now }
    memory.billing.setLimits(owner, { requestCents: 1, dayCents: 1, monthCents: 1 })
    assert.throws(() => memory.start('other-owner', cloudId, turn, 'Запрос', 'ru', 'v1', { reservation, confirmed: true }), /not_found/)
    assert.equal(memory.billing.report('other-owner', now).pendingNanos, 0)
    const reservedId = memory.start(owner, cloudId, turn, 'Запрос', 'ru', 'v1', { reservation, confirmed: true })
    assert.ok(reservedId)
    id = reservedId
    assert.throws(() => memory.billing.reconcile(owner, id, 0), /not_found/)
    memory.checkpoint(cloudId, turn, 'Сохранённый фрагмент')
  }

  using memory = new TestMemory(path)
  memory.recoverInterrupted()
  assert.equal(memory.getTurn(cloudId, turn)?.status, 'interrupted')
  assert.equal(memory.replyProfile(owner), 'deep')
  assert.equal(memory.getTurn(cloudId, turn)?.output, 'Сохранённый фрагмент')
  memory.requireContinuation(cloudId, turn)
  assert.equal(memory.billing.report(owner, later).pending[0].id, id)
  assert.throws(() => memory.billing.check(owner, 4_000_000, later), /budget_limit/)
  assert.equal(memory.delete(owner, cloudId), true)
  assert.equal(memory.billing.report(owner, later).pendingNanos, 7_000_000)
  assert.throws(() => memory.billing.reconcile('other-owner', id, 0), /not_found/)
  memory.billing.reconcile(owner, id, 200_000)
  assert.equal(memory.billing.report(owner, later).pendingNanos, 0)
  assert.equal(memory.billing.report(owner, now).month.costNanos, 200_000)
  assert.throws(() => memory.billing.reconcile(owner, id, 0), /not_found/)
  assert.equal(memory.billing.report(owner, later).limits.monthCents, 1)
})
