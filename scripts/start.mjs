import { spawn } from 'node:child_process'
import { supervisePdf } from './pdf-supervisor.ts'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BackupService } from '../server/backup/service.ts'
import { backupProblem } from '../server/backup/error.ts'
import { diskVersion } from '../server/backup/sqlite.ts'
import { dataSchemaVersion } from '../server/memory.ts'
import { readBackupRequest } from '../shared/backup.ts'
import { backupFolders, promptRecoveryPhrase } from './backup-prompt.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const data = resolve(process.env.MANSUR_DATA_DIR || join(root, '.mansur-data'))
let service

async function start() {
  if (root.includes('*') || data.includes('*')) throw new Error('wildcard_path')
  service = await BackupService.open(data, backupFolders())
  const before = await diskVersion(service.database)
  if ((service.automatic || before && before < dataSchemaVersion) && process.stdin.isTTY) {
    try { service.unlock(await promptRecoveryPhrase()) } catch { /* An old schema still requires a verified snapshot. */ }
  }
  if (before && before < dataSchemaVersion) {
    if (!service.unlocked) {
      console.error('Run npm run backup -- migrate to migrate with an encrypted snapshot.')
      throw new Error('backup_phrase_required')
    }
    await service.prepareMigration()
  }
  const runtimeDirectory = resolve(service.database, '..')
  if (runtimeDirectory.includes('*')) throw new Error('wildcard_path')
  const read = ['package.json', 'server', 'shared', 'dist', 'node_modules'].map((name) => `--allow-fs-read=${join(root, name)}`)
  const allowed = ['', '-wal', '-shm', '-journal'].flatMap((suffix) => {
    const file = service.database + suffix
    return [`--allow-fs-read=${file}`, `--allow-fs-write=${file}`]
  })
  const env = { MANSUR_DATA_DIR: runtimeDirectory }
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === 'MANSUR_LOCAL_PASSWORD' && process.env.MANSUR_PASSWORD_FROM_STDIN === '1') continue
    if (['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'MANSUR_LOCAL_PASSWORD', 'MANSUR_PASSWORD_FROM_STDIN', 'MANSUR_ENABLE_OPENAI',
      'MANSUR_ENABLE_OPENAI_STT', 'MANSUR_ENABLE_AZURE_TTS', 'MANSUR_AZURE_MAX_USD_PER_MILLION',
      'MANSUR_ENABLE_AZURE_STT', 'MANSUR_ENABLE_ELEVEN_STT', 'MANSUR_ENABLE_ELEVEN_TTS',
      'MANSUR_AZURE_STT_MAX_USD_PER_HOUR', 'MANSUR_ELEVEN_STT_MAX_USD_PER_HOUR', 'MANSUR_ELEVEN_TTS_MAX_USD_PER_MILLION',
      'MANSUR_ENABLE_BRAVE_SEARCH', 'MANSUR_BRAVE_MAX_USD_PER_1000', 'MANSUR_REMOTE_ORIGIN', 'MANSUR_ENABLE_TELEGRAM'].includes(key.toUpperCase())) env[key] = value
  }
  const child = spawn(process.execPath, ['--permission', ...read, ...allowed, join(root, 'server', 'index.ts')], {
    cwd: root, env, stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  })
  let restore = false
  let stopping = false
  let startupReady = false
  const send = (message) => { if (child.connected) child.send(message, () => {}) }
  const pdf = supervisePdf(root,send)
  const stop = () => {
    pdf.close()
    if (stopping) return
    stopping = true
    // IPC lets Windows close SQLite and finish pending usage records before exit.
    if (startupReady) send({ backup: 'stop' })
    else child.kill('SIGTERM')
  }
  const schedule = () => {
    if (!stopping) void service.tick().catch((error) => console.error('Backup schedule:', backupProblem(error)))
  }
  const check = setInterval(schedule, 30_000)
  check.unref()
  child.on('message', (message) => {
    if (!message || typeof message !== 'object') return
    if (message.pdf) { pdf.receive(message,stopping); return }
    if (message.backup === 'ready') {
      startupReady = true
      schedule()
      return
    }
    if (message.backup !== 'request' || typeof message.id !== 'string') return
    void (async () => {
      try {
        const request = readBackupRequest(message.request)
        if (!request || stopping) throw new Error('invalid_request')
        const payload = await service.call(request)
        send({ backup: 'response', id: message.id, payload })
        if (payload.restartRequired) {
          restore = true
          setTimeout(stop, 750).unref()
        } else if (request.action === 'policy' || request.action === 'unlock') schedule()
      } catch (error) { send({ backup: 'response', id: message.id, problem: backupProblem(error) }) }
    })()
  })
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  }).finally(() => {
    pdf.close()
    clearInterval(check)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  })
  if (restore && result.code === 0 && !result.signal) {
    await service.installConfirmed()
    console.log('Recovery completed. Use npm start to open the restored data.')
  }
  process.exitCode = result.code ?? (result.signal === 'SIGINT' ? 130 : 1)
}

try { await start() } catch (error) {
  console.error('MANSUR startup or recovery failed:', backupProblem(error))
  process.exitCode = 1
} finally { await service?.close() }
