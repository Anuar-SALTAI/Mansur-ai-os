import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BackupService } from '../server/backup/service.ts'
import { BackupError, backupProblem } from '../server/backup/error.ts'
import { diskVersion } from '../server/backup/sqlite.ts'
import { Memory, dataSchemaVersion } from '../server/memory.ts'
import { readBackupRequest } from '../shared/backup.ts'
import { backupFolders, readRecoveryPhrase } from './backup-prompt.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const data = resolve(process.env.MANSUR_DATA_DIR || resolve(root, '.mansur-data'))
const [command, target, id, consent, ...extra] = process.argv.slice(2)
let service
try {
  if (extra.length || !['status', 'create', 'verify', 'restore', 'migrate'].includes(command) ||
    (['status', 'migrate'].includes(command) && target !== undefined) || (command === 'create' && id !== undefined) ||
    (command === 'verify' && consent !== undefined) || (command === 'restore' && consent !== '--confirm')) {
    console.error('Usage: npm run backup -- status | create [local|secondary|offsite] | verify TARGET ID | restore TARGET ID --confirm | migrate')
    throw new Error('usage')
  }
  service = await BackupService.open(data, backupFolders())
  if (command === 'status') {
    console.log(JSON.stringify({ database: service.database, ...await service.report() }, null, 2))
  } else if (command === 'create') {
    const request = readBackupRequest({ action: 'create', targets: [target ?? 'local'] })
    if (!request) throw new Error('invalid_target')
    service.unlock(await readRecoveryPhrase())
    const result = await service.call(request)
    if (result.report?.problems[target ?? 'local']) throw new BackupError(result.report.problems[target ?? 'local'])
    console.log(JSON.stringify(result, null, 2))
  } else if (command === 'verify' || command === 'restore') {
    const request = readBackupRequest({ action: command === 'verify' ? 'verify' : 'prepare', target, id, passphrase: await readRecoveryPhrase() })
    if (!request) throw new Error('invalid_archive')
    const result = await service.call(request)
    if (command === 'restore') {
      const confirmation = readBackupRequest({ action: 'restore', ticket: result.ticket, confirmed: true })
      if (!confirmation) throw new Error('invalid_ticket')
      await service.call(confirmation)
      await service.installConfirmed()
      console.log(JSON.stringify({ database: service.database, restored: true, reconcileFinances: true }))
    } else console.log(JSON.stringify(result, null, 2))
  } else if (command === 'migrate') {
    const version = await diskVersion(service.database)
    if (!version || version >= dataSchemaVersion) console.log('No pre-migration snapshot required.')
    else {
      service.unlock(await readRecoveryPhrase())
      await service.prepareMigration()
      const migrated = new Memory(service.database)
      migrated.close()
      console.log('Migration completed after an encrypted, verified safety snapshot.')
    }
  }
} catch (error) {
  console.error('Backup operation failed:', backupProblem(error))
  process.exitCode = 1
} finally {
  await service?.close()
}
