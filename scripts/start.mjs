import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const data = resolve(process.env.MANSUR_DATA_DIR || join(root, '.mansur-data'))

if (root.includes('*') || data.includes('*')) {
  console.error('The installation and data paths must not contain a wildcard.')
  process.exitCode = 1
} else {
  const read = ['package.json', 'server', 'shared', 'dist', 'node_modules']
    .map((name) => `--allow-fs-read=${join(root, name)}`)
  const database = join(data, 'mansur.sqlite')
  const sqliteFiles = ['', '-wal', '-shm', '-journal'].map((suffix) => database + suffix)
  const sqlite = sqliteFiles.flatMap((file) => [`--allow-fs-read=${file}`, `--allow-fs-write=${file}`])
  try {
    if (process.platform !== 'win32') process.umask(0o077)
    mkdirSync(data, { recursive: true, mode: 0o700 })
  } catch {
    console.error('Could not prepare the MANSUR data directory.')
    process.exit(1)
  }
  // Keep provider credentials and Node debug/TLS overrides out of the child environment.
  const env = { MANSUR_DATA_DIR: data }
  for (const [key, value] of Object.entries(process.env)) {
    if (['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'MANSUR_LOCAL_PASSWORD', 'MANSUR_ENABLE_OPENAI',
      'MANSUR_ENABLE_OPENAI_STT', 'MANSUR_ENABLE_AZURE_TTS', 'MANSUR_AZURE_MAX_USD_PER_MILLION',
      'MANSUR_ENABLE_AZURE_STT', 'MANSUR_ENABLE_ELEVEN_STT', 'MANSUR_ENABLE_ELEVEN_TTS',
      'MANSUR_AZURE_STT_MAX_USD_PER_HOUR', 'MANSUR_ELEVEN_STT_MAX_USD_PER_HOUR', 'MANSUR_ELEVEN_TTS_MAX_USD_PER_MILLION',
      'MANSUR_ENABLE_BRAVE_SEARCH', 'MANSUR_BRAVE_MAX_USD_PER_1000'].includes(key.toUpperCase())) {
      env[key] = value
    }
  }
  const child = spawn(process.execPath, [
    '--permission', ...read, ...sqlite, join(root, 'server', 'index.ts'),
  ], { cwd: root, env, stdio: 'inherit' })
  child.once('error', () => {
    console.error('Could not start the restricted MANSUR runtime.')
    process.exitCode = 1
  })
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1)
  })
  process.once('SIGINT', () => child.kill('SIGINT'))
  process.once('SIGTERM', () => child.kill('SIGTERM'))
}
