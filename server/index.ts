import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MansurCore } from './core.ts'
import { HOST, integrationApi, staticFiles } from './http.ts'
import { Memory } from './memory.ts'
import { MockProvider } from './providers/mock.ts'
import { readOpenAIKey } from './credentials.ts'
import { ModelRouter } from './providers/router.ts'
import { tariffs } from './tariffs.ts'
import { OpenAIProvider } from './providers/openai.ts'

const password = process.env.MANSUR_LOCAL_PASSWORD
const enableCloud = process.env.MANSUR_ENABLE_OPENAI
const root = fileURLToPath(new URL('../', import.meta.url))
const port = 8787

async function main() {
  if (!process.permission || process.permission.has('fs.read') || process.permission.has('fs.write') ||
    process.permission.has('child')) {
    console.error('Start MANSUR with npm start to enable restricted permissions.')
    process.exitCode = 1
    return
  }
  if (!password || password.trim().length < 16 || password.length > 256) {
    console.error('MANSUR_LOCAL_PASSWORD: use a passphrase of 16–256 characters.')
    process.exitCode = 1
    return
  }
  if (enableCloud && enableCloud !== '0' && enableCloud !== '1') {
    console.error('MANSUR_ENABLE_OPENAI: use 0 or 1.')
    process.exitCode = 1
    return
  }
  let key: string | undefined
  if (enableCloud === '1') {
    try {
      key = await readOpenAIKey(process.stdin)
    } catch {
      console.error('Supply an OpenAI credential on stdin from the trusted host secret store.')
      process.exitCode = 1
      return
    }
  }
  const router = new ModelRouter(new MockProvider(), Object.keys(tariffs).map((id) => ({
    id, provider: 'openai', client: key ? new OpenAIProvider(key, id) : null,
  })))

  let files: ReturnType<typeof staticFiles>
  try {
    files = staticFiles(join(root, 'dist'))
  } catch {
    console.error('Frontend build missing or invalid. Run npm run build.')
    process.exitCode = 1
    return
  }

  let core: MansurCore
  let memory: Memory | undefined
  const server = integrationApi({
    core: () => core, password, files,
    audit: (event) => console.info('[mansur]', event),
  })
  try {
    await new Promise<void>((done, reject) => {
      server.once('error', reject)
      server.listen(port, HOST, done)
    })

    if (process.platform !== 'win32') process.umask(0o077)
    const directory = resolve(process.env.MANSUR_DATA_DIR || join(root, '.mansur-data'))
    memory = new Memory(join(directory, 'mansur.sqlite'))
    memory.recoverInterrupted()
    core = new MansurCore(memory, router)
    console.info(`MANSUR AI OS · http://${HOST}:${port} · mock`)
  } catch (error) {
    memory?.close()
    server.close()
    const taken = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
    console.error(taken ? 'Port 8787 is already in use.' : 'MANSUR startup failed. Check the build and data directory.')
    process.exitCode = 1
    return
  }

  const stop = () => {
    server.close(() => void core.stop().finally(() => memory?.close()))
    server.closeAllConnections()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

await main()
