import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MansurCore } from './core.ts'
import { HOST, integrationApi, staticFiles } from './http.ts'
import { Memory } from './memory.ts'
import { MockProvider } from './providers/mock.ts'
import { OpenAIProvider } from './providers/openai.ts'

const password = process.env.MANSUR_LOCAL_PASSWORD
const name = process.env.MANSUR_PROVIDER ?? 'mock'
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
  if (name !== 'mock' && name !== 'openai') {
    console.error('MANSUR_PROVIDER: use mock or openai.')
    process.exitCode = 1
    return
  }
  const model = process.env.MANSUR_OPENAI_MODEL?.trim()
  const key = name === 'openai' ? process.env.OPENAI_API_KEY?.trim() : undefined
  if (name === 'openai' && (!model || !key || model.length > 200)) {
    console.error('Set OPENAI_API_KEY and MANSUR_OPENAI_MODEL for the OpenAI provider.')
    process.exitCode = 1
    return
  }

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
    const provider = key && model ? new OpenAIProvider(key, model) : new MockProvider()
    core = new MansurCore(memory, provider, name)
    console.info(`MANSUR AI OS · http://${HOST}:${port} · ${name}`)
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
