import { removeAccountabilityDelivery } from '../accountability/store.ts'
import { suspendRestoredAcademy } from '../academy/store.ts'
import { suspendRestoredFactory } from '../factory/store.ts'
import { suspendRestoredAgents } from '../agents/store.ts'
import { suspendRestoredSchedules } from '../autonomy/store.ts'
import { stripRemoteTrust } from '../remote/store.ts'
import { lstat } from 'node:fs/promises'
import { backup, DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { Memory, dataSchemaVersion, initializeSchema } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import { BackupError } from './error.ts'
import { checkSpace, maxDatabaseBytes, ordinaryFile } from './files.ts'

const schemas = new Map<number, string>()
function schemaFingerprint(db: DatabaseSync) {
  return JSON.stringify(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all())
}
function checkSchema(db: DatabaseSync, version: number) {
  if (!Number.isInteger(version) || version < 1 || version > dataSchemaVersion) throw new BackupError('incompatible')
  let expected = schemas.get(version)
  if (!expected) {
    using model = new DatabaseSync(':memory:')
    initializeSchema(model, 0, version)
    expected = schemaFingerprint(model)
    schemas.set(version, expected)
  }
  if (expected !== schemaFingerprint(db)) throw new BackupError('incompatible')
}
function settings(db: DatabaseSync) {
  db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;')
}
function versionOf(db: DatabaseSync) { return Number(db.prepare('PRAGMA user_version').get()?.user_version) }

export async function diskVersion(path: string) {
  try { await ordinaryFile(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    using db = new DatabaseSync(path, { readOnly: true })
    settings(db)
    const version = versionOf(db)
    if (!Number.isInteger(version) || version < 0 || version > dataSchemaVersion) throw new BackupError('incompatible')
    if (version === 0 && db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw new BackupError('incompatible')
    return version
  } catch (error) {
    if (error instanceof BackupError) throw error
    throw new BackupError('integrity')
  }
}

function checkSecrets(db: DatabaseSync, phrase?: Uint8Array) {
  const indicators = /(?:\b(?:password|passwd|passphrase|authorization|access[-_ ]?token|refresh[-_ ]?token|api[-_ ]?key|secret|client[-_ ]?secret)\s*["']?\s*[:=]\s*["']?[^\s"']|\b(?:github_pat_|gh[pousr]_|xox[baprs]-|AKIA|ASIA|AIza|sk-(?:proj-|ant-|svcacct-)?)[A-Za-z\d_-]{16,}|\beyJ[A-Za-z\d_-]{8,}\.[A-Za-z\d_-]{8,}\.|\bBearer\s+[A-Za-z\d._-]{16,}|https?:\/\/[^\s/:]+:[^\s/@]+@|[?&](?:api[-_]?key|secret|signature|token|password)=[^&\s]+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu
  const archivePhrase = phrase && new TextDecoder().decode(phrase).normalize('NFKC')
  const localPassword = process.env.MANSUR_LOCAL_PASSWORD?.normalize('NFKC')
  for (const row of db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'").iterate()) {
    const name = String(row.name)
    if (!/^[a-z_]+$/u.test(name)) throw new BackupError('incompatible')
    for (const record of db.prepare(`SELECT * FROM "${name}"`).iterate()) {
      for (const value of Object.values(record)) {
        if (value instanceof Uint8Array) throw new BackupError('incompatible')
        if (typeof value !== 'string') continue
        try {
          assertNoMemorySecrets(value)
          const normal = value.normalize('NFKC')
          if (indicators.test(normal) || (archivePhrase && normal.includes(archivePhrase)) ||
            (localPassword && normal.includes(localPassword))) throw new BackupError('secret')
        } catch { throw new BackupError('secret') }
      }
    }
  }
}

export async function inspectSnapshot(path: string, expectedVersion?: number, scanSecrets = true, phrase?: Uint8Array) {
  await ordinaryFile(path)
  try {
    using db = new DatabaseSync(path, { readOnly: true })
    settings(db)
    const version = versionOf(db)
    if (expectedVersion !== undefined && version !== expectedVersion) throw new BackupError('incompatible')
    checkSchema(db, version)
    const integrity = db.prepare('PRAGMA integrity_check(1)').get()
    if (integrity?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) throw new BackupError('integrity')
    if (scanSecrets) checkSecrets(db, phrase)
    return version
  } catch (error) {
    if (error instanceof BackupError) throw error
    throw new BackupError('integrity')
  }
}

export async function snapshot(database: string, target: string, phrase: Uint8Array, signal?: AbortSignal) {
  signal?.throwIfAborted()
  await ordinaryFile(database)
  const copy = new DatabaseSync(database, { readOnly: true })
  try {
    settings(copy)
    const pageSize = Number(copy.prepare('PRAGMA page_size').get()?.page_size)
    const bytes = Number(copy.prepare('PRAGMA page_count').get()?.page_count) * pageSize
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxDatabaseBytes) throw new BackupError('space')
    await checkSpace(dirname(target), bytes * 3)
    await backup(copy, target, { rate: 128 })
  } finally { copy.close() }
  signal?.throwIfAborted()
  if ((await lstat(target)).size > maxDatabaseBytes) throw new BackupError('space')
  {
    using db = new DatabaseSync(target)
    db.exec('PRAGMA secure_delete = ON; BEGIN IMMEDIATE;')
    removeAccountabilityDelivery(db)
    stripRemoteTrust(db)
    db.exec('COMMIT;')
  }
  const version = await inspectSnapshot(target, undefined, true, phrase)
  // Rebuild the private snapshot to discard freelist bytes. Credential scanning
  // above reads live values and never edits the owner's working database.
  {
    using db = new DatabaseSync(target)
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON; VACUUM;')
  }
  await inspectSnapshot(target, version, false)
  return version
}

export function markRestored(path: string, archivedAt: number) {
  const migrated = new Memory(path)
  migrated.close()
  using db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;')
  db.exec('BEGIN IMMEDIATE')
  db.prepare('INSERT OR REPLACE INTO recovery_finance VALUES (1, ?, ?)').run(archivedAt, Date.now())
  db.exec("UPDATE model_charges SET state = 'unconfirmed' WHERE state = 'reserved'")
  suspendRestoredAgents(db, 'local-owner')
  suspendRestoredFactory(db)
  suspendRestoredAcademy(db)
  suspendRestoredSchedules(db)
  removeAccountabilityDelivery(db, true)
  stripRemoteTrust(db)
  db.exec('COMMIT')
}
