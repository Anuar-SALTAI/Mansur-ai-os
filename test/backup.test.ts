import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { seal } from '../server/backup/archive.ts'
import { BackupError } from '../server/backup/error.ts'
import { BackupService } from '../server/backup/service.ts'
import { diskVersion } from '../server/backup/sqlite.ts'
import { type Memory, dataSchemaVersion, initializeSchema } from '../server/memory.ts'
import { readBackupRequest } from '../shared/backup.ts'
import { TestMemory, tempDirectory } from './fixtures/resources.ts'

const phrase = 'synthetic mango bicycle test phrase'
const user = 'local-owner'
const note = 'Қазақстанның демографиясы: проверка переносимости'
const source = { url: 'https://stat.gov.kz/', title: 'Синтетический источник', retrievedAt: 100,
  official: true, read: true }
const location = (root: string, id: string) => join(root, 'backups', id + '.mansurbak')
const request = (id: string, passphrase = phrase) => ({ target: 'local' as const, id, passphrase })
const isProblem = (problem: string) => ({ problem })
const reservation = (maxNanos: number) => ({ maxNanos, model: 'gpt-6-luna', tariffVersion: 'fixture', openedAt: Date.now() })

function example(db: Memory) {
  const conversation = db.create(user, 'gpt-6-luna').id
  const turn = randomUUID()
  db.setCloudConsentMode(user, 'always')
  db.setInternetPolicy(user, 'auto', 'wikimedia')
  db.billing.setLimits(user, { requestCents: 3, dayCents: 20, monthCents: 70 })
  db.start(user, conversation, turn, note, 'kk', 'fixture', { reservation: reservation(10_000) })
  db.finish(conversation, turn, 'Результат', 'completed', null, { costNanos: 400 }, [source])
  const pending = randomUUID()
  db.start(user, conversation, pending, 'Следующий запрос', 'ru', 'fixture', { reservation: reservation(800) })
  db.finish(conversation, pending, '', 'failed', 'provider_connection', 'unconfirmed')
  const entry = db.persistent.save(user, { title: 'Балық аулау', text: 'Интерес к рыбалке',
    category: 'preferences', status: 'confirmed', cloudAllowed: false }, { kind: 'manual' })
  return { conversation, turn, entry }
}

async function create(service: BackupService) {
  await service.call({ action: 'unlock', passphrase: phrase })
  const created = await service.call({ action: 'create', targets: ['local'] })
  assert.ok('report' in created)
  assert.deepEqual(created.report.problems, {})
  assert.equal(created.report.busy, false)
  return created.report.locations.find((item) => item.id === 'local')!.archives[0].id
}

async function confirm(service: BackupService, id: string) {
  const proposed = await service.call({ action: 'prepare', ...request(id) })
  assert.ok('ticket' in proposed)
  assert.equal(proposed.manifest.schemaVersion, dataSchemaVersion)
  assert.deepEqual(await service.call({ action: 'restore', ticket: proposed.ticket, confirmed: true }), { restartRequired: true })
}

test('online SQLite snapshot preserves WAL, sources, memory, consent and billing on a clean installation', async () => {
  using dir = tempDirectory('mansur-backup-')
  const root = join(dir.path, 'original')
  const fresh = join(dir.path, 'new-installation')
  const original = await BackupService.open(root)
  let id: string
  let data: ReturnType<typeof example>
  try {
    using storage = new TestMemory(original.database)
    data = example(storage)
    id = await create(original)
    assert.equal(storage.getTurn(data.conversation, data.turn)?.input, note)
    storage.create(user)
    assert.equal((await readFile(location(root, id))).includes(Buffer.from(note)), false)
    assert.equal((await readFile(location(root, id))).includes(Buffer.from(phrase)), false)
    assert.equal((await readFile(join(root, '.backup-control', 'state.json'), 'utf8')).includes(phrase), false)
  } finally { await original.close() }

  const clean = await BackupService.open(fresh)
  try {
    await copyFile(location(root, id), location(fresh, id))
    const fileVerified = await clean.call({ action: 'verify', ...request(id) })
    assert.ok('archive' in fileVerified && fileVerified.archive.verifiedAt)
    await confirm(clean, id)
    await clean.installConfirmed()
    assert.notEqual(clean.database, join(fresh, 'mansur.sqlite'))
    using restored = new TestMemory(clean.database)
    const saved = restored.getTurn(data.conversation, data.turn)
    assert.equal(saved?.input, note)
    assert.deepEqual(saved?.researchSources, [source])
    assert.equal(restored.persistent.get(user, data.entry.id)?.text, data.entry.text)
    assert.deepEqual({ ...restored.internetPolicy(user) }, { mode: 'auto', provider: 'wikimedia' })
    assert.equal(restored.cloudConsentMode(user), 'always')
    const now = Date.now()
    assert.equal(restored.billing.report(user, now).day.costNanos, 400)
    assert.equal(restored.billing.report(user, now).pendingNanos, 800)
    assert.equal(restored.billing.report(user, now).remainingNanos, 0)
    assert.throws(() => restored.billing.check(user, 1, now, undefined, 'search'), { code: 'backup_finance' })
    assert.throws(() => restored.billing.reconcileRecovery(user, 50, true), { code: 'backup_finance' })
    const pending = restored.billing.report(user, now).pending[0]
    restored.billing.reconcile(user, pending.id, 300)
    assert.throws(() => restored.billing.reconcileRecovery(user, 50, false), { code: 'invalid_request' })
    restored.billing.reconcileRecovery(user, 50, true)
    assert.equal(restored.billing.report(user, now).day.costNanos, 750)
    assert.equal(restored.billing.report(user, now).limits.monthCents, 70)
    assert.doesNotThrow(() => restored.billing.check(user, 1, now))
    assert.throws(() => restored.billing.reconcileRecovery(user, 50, true), { code: 'conflict' })
  } finally { await clean.close() }
  const reopened = await BackupService.open(fresh)
  try {
    assert.match(reopened.database, /\.backup-slots/u)
    using storage = new TestMemory(reopened.database)
    assert.equal(storage.billing.recoveryStatus(), undefined)
  } finally { await reopened.close() }
})

test('wrong password, corrupted ciphertext, misnamed archive and incompatible schema leave no staging data', async () => {
  using dir = tempDirectory('mansur-backup-integrity-')
  const service = await BackupService.open(dir.path)
  try {
    using db = new TestMemory(service.database)
    db.create(user)
    const id = await create(service)
    await assert.rejects(service.call({ action: 'prepare', ...request(id, 'wrong synthetic password fixture') }), isProblem('bad_archive'))
    const contents = await readFile(location(dir.path, id))
    const renamed = randomUUID()
    await writeFile(location(dir.path, renamed), contents)
    await assert.rejects(service.call({ action: 'verify', ...request(renamed) }), isProblem('bad_archive'))
    contents[contents.length - 1] ^= 1
    await writeFile(location(dir.path, id), contents)
    await assert.rejects(service.call({ action: 'prepare', ...request(id) }), isProblem('bad_archive'))
    const nextId = randomUUID()
    const payload = join(dir.path, 'closed.sqlite')
    { using closed = new TestMemory(payload); closed.create(user) }
    await seal(location(dir.path, nextId), payload, { id: nextId, appVersion: '9.9.9',
      schemaVersion: dataSchemaVersion + 1, createdAt: Date.now() }, Buffer.from(phrase))
    await assert.rejects(service.call({ action: 'prepare', ...request(nextId) }), isProblem('incompatible'))
    assert.equal(readBackupRequest({ action: 'prepare', ...request('../../mansur.sqlite') }), undefined)
    assert.equal(readBackupRequest({ action: 'restore', ticket: randomUUID(), confirmed: false }), undefined)
    await assert.rejects(service.call({ action: 'restore', ticket: randomUUID(), confirmed: true }), isProblem('invalid'))
    assert.ok(!(await readdir(join(dir.path, '.backup-control'))).some((name) => name.startsWith('stage-')))
    assert.equal(db.find(user, db.create(user).id)?.model, 'mock')
  } finally { await service.close() }
})

test('unplugged disk, low space and an interrupted archive keep the last verified copy', async () => {
  using dir = tempDirectory('mansur-backup-media-')
  const root = join(dir.path, 'profiles')
  const disk = join(dir.path, 'removable')
  await mkdir(disk)
  let mode = 'normal'
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const service = await BackupService.open(root, { secondary: disk }, Date.now, async (path) => {
    if (path === disk) return
    if (mode === 'space') throw new BackupError('space')
    if (mode === 'abort') { entered.resolve(); await release.promise }
  })
  let closed = false
  try {
    using db = new TestMemory(service.database)
    db.create(user)
    const first = await create(service)
    await assert.rejects(BackupService.open(root), isProblem('busy'))
    const second = await service.call({ action: 'create', targets: ['secondary'] })
    assert.ok('report' in second && second.report.locations.find((item) => item.id === 'secondary')?.archives[0].verifiedAt)
    await rename(disk, disk + '-detached')
    await mkdir(disk)
    mode = 'space'
    const failed = await service.call({ action: 'create', targets: ['local', 'secondary'] })
    assert.ok('report' in failed)
    assert.deepEqual(failed.report.problems, { local: 'space', secondary: 'unavailable' })
    assert.deepEqual(await readdir(disk), [])
    mode = 'abort'
    const interrupted = service.call({ action: 'create', targets: ['local'] })
    await entered.promise
    const finish = service.close()
    closed = true
    release.resolve()
    await Promise.all([interrupted, finish])
    assert.deepEqual(await readdir(join(root, 'backups')), [first + '.mansurbak'])
    assert.ok(!(await readdir(join(root, '.backup-control'))).some((name) => name.startsWith('stage-')))
  } finally { if (!closed) await service.close() }
})

test('a restart catches up a missed UTC day and rotates only after validating a newer copy', async () => {
  using dir = tempDirectory('mansur-backup-schedule-')
  let now = Date.UTC(2026, 0, 1, 2)
  const prior = await BackupService.open(dir.path, {}, () => now)
  let id: string
  try {
    using db = new TestMemory(prior.database)
    db.create(user)
    id = await create(prior)
    await prior.call({ action: 'policy', policy: { automatic: true, retentionDays: 1, targets: ['local'] } })
  } finally { await prior.close() }
  now += 3 * 86_400_000
  const next = await BackupService.open(dir.path, {}, () => now)
  try {
    await next.tick()
    assert.deepEqual((await next.report()).missed, ['local'])
    assert.deepEqual(await readdir(join(dir.path, 'backups')), [id + '.mansurbak'])
    await next.call({ action: 'unlock', passphrase: phrase })
    await next.tick()
    assert.deepEqual((await next.report()).missed, [])
    const other = (await next.report()).locations[0].archives
    assert.equal(other.length, 1)
    assert.notEqual(other[0].id, id)
    assert.equal(other[0].verifiedAt, now)
    now += 5 * 60_000
    await next.tick()
    assert.deepEqual((await next.report()).locations[0].archives, other)
  } finally { await next.close() }
})

test('the migration snapshot has the original schema and recovery preserves a damaged original', async () => {
  using dir = tempDirectory('mansur-backup-migrate-')
  const service = await BackupService.open(dir.path)
  try {
    { using legacy = new DatabaseSync(service.database); initializeSchema(legacy, 0, 9) }
    await assert.rejects(service.prepareMigration(), isProblem('locked'))
    service.unlock(phrase)
    assert.equal(await service.prepareMigration(), true)
    assert.equal(await diskVersion(service.database), 9)
    const before = (await service.report()).locations[0].archives[0]
    assert.equal(before.schemaVersion, 9)
    const checked = await service.call({ action: 'verify', ...request(before.id) })
    assert.ok('archive' in checked && checked.archive.schemaVersion === 9)
    { using db = new TestMemory(service.database); db.create(user) }
    const archive = await create(service)
    const broken = Buffer.from('synthetic damaged data')
    const original = service.database
    await writeFile(original, broken)
    await confirm(service, archive)
    await service.installConfirmed()
    assert.deepEqual(await readFile(original), broken)
    assert.equal(await diskVersion(service.database), dataSchemaVersion)
  } finally { await service.close() }
})

test('credential-like records block encryption and stay local without publishing plaintext or an archive', async () => {
  using dir = tempDirectory('mansur-backup-secret-')
  const service = await BackupService.open(dir.path)
  try {
    using db = new TestMemory(service.database)
    const conversation = db.create(user).id
    const turn = randomUUID()
    const synthetic = 'authorization' + ': ' + 'synthetic-removal-required'
    db.start(user, conversation, turn, synthetic, 'ru', 'fixture')
    db.finish(conversation, turn, 'Фиктивная запись', 'completed', null)
    const failed = await service.call({ action: 'unlock', passphrase: phrase })
    assert.ok('report' in failed && failed.report.unlocked)
    const result = await service.call({ action: 'create', targets: ['local'] })
    assert.ok('report' in result)
    assert.equal(result.report.problems.local, 'secret')
    assert.equal(JSON.stringify(result).includes(synthetic), false)
    assert.deepEqual(await readdir(join(dir.path, 'backups')), [])
    assert.ok(!(await readdir(join(dir.path, '.backup-control'))).some((name) => name.startsWith('stage-')))
    assert.equal(db.getTurn(conversation, turn)?.input, synthetic)

    const otherPath = join(dir.path, 'other-profile')
    const other = await BackupService.open(otherPath)
    try {
      using copy = new TestMemory(other.database)
      const thread = copy.create(user).id
      copy.start(user, thread, turn, phrase, 'ru', 'fixture')
      copy.finish(thread, turn, 'Фиктивная запись', 'completed', null)
      other.unlock(phrase)
      const blocked = await other.call({ action: 'create', targets: ['local'] })
      assert.ok('report' in blocked && blocked.report.problems.local === 'secret')
      assert.deepEqual(await readdir(join(otherPath, 'backups')), [])
    } finally { await other.close() }
  } finally { await service.close() }
})
