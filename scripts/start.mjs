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
  const child = spawn(process.execPath, [
    '--permission', ...read, ...sqlite, join(root, 'server', 'index.ts'),
  ], { cwd: root, env: { ...process.env, NODE_OPTIONS: '', MANSUR_DATA_DIR: data }, stdio: 'inherit' })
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
