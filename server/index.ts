import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MansurCore } from './core.ts'
import { HOST, integrationApi, staticFiles } from './http.ts'
import { Memory } from './memory.ts'
import { MockProvider } from './providers/mock.ts'
import { readLaunchCredentials, readServiceKeys, validLocalPassword } from './credentials.ts'
import { ModelRouter } from './providers/router.ts'
import { tariffs } from './tariffs.ts'
import { OpenAIProvider } from './providers/openai.ts'
import { InternetTools } from './internet/tools.ts'
import { connectedDocx,connectedPdf,renderHtml } from './knowledge/pdf.ts'
import { connectedBackup } from './backup/ipc.ts'
import { RemoteGateway, remoteOrigin } from './remote/gateway.ts'
import { TelegramBotApi } from './remote/telegram-api.ts'
import { TelegramChannel } from './remote/telegram.ts'

import { AzureSpeech, OpenAITranscription } from './voice/providers.ts'
import { VoiceSessionManager } from './voice/session.ts'
import { azureRate, hourlyRate, elevenCharacterRate } from './voice/tariffs.ts'
import { AzureTranscription } from './voice/azure-stt.ts'
import { ElevenLabsVoice } from './voice/elevenlabs.ts'

const passwordFromStdin = process.env.MANSUR_PASSWORD_FROM_STDIN ?? '0'
const enableCloud = process.env.MANSUR_ENABLE_OPENAI ?? '0'
const enableTranscription = process.env.MANSUR_ENABLE_OPENAI_STT ?? '0'
const enableSynthesis = process.env.MANSUR_ENABLE_AZURE_TTS ?? '0'
const enableAzureStt = process.env.MANSUR_ENABLE_AZURE_STT ?? '0'
const enableElevenStt = process.env.MANSUR_ENABLE_ELEVEN_STT ?? '0'
const enableElevenTts = process.env.MANSUR_ENABLE_ELEVEN_TTS ?? '0'
const enableBrave = process.env.MANSUR_ENABLE_BRAVE_SEARCH ?? '0'
const enableTelegram = process.env.MANSUR_ENABLE_TELEGRAM ?? '0'
const root = fileURLToPath(new URL('../', import.meta.url))
const port = 8787

async function main() {
  if (!process.permission || process.permission.has('fs.read') || process.permission.has('fs.write') ||
    process.permission.has('child')) {
    console.error('Start MANSUR with npm start to enable restricted permissions.')
    process.exitCode = 1
    return
  }
  if ([passwordFromStdin, enableCloud, enableTranscription, enableSynthesis, enableAzureStt, enableElevenStt, enableElevenTts, enableBrave, enableTelegram].some((setting) => setting !== '0' && setting !== '1')) {
    console.error('Provider switches accept only 0 or 1.')
    process.exitCode = 1
    return
  }
  const useOpenAI = enableCloud === '1' || enableTranscription === '1'
  const useAzure = enableSynthesis === '1' || enableAzureStt === '1'
  const useEleven = enableElevenStt === '1' || enableElevenTts === '1'
  const useBrave = enableBrave === '1'
  const useTelegram = enableTelegram === '1'
  const braveCeiling = process.env.MANSUR_BRAVE_MAX_USD_PER_1000 ?? ''
  const braveRate = /^\d{1,4}(?:\.\d{1,3})?$/u.test(braveCeiling) ? Math.round(Number(braveCeiling) * 1_000_000) : 0
  const rate = enableSynthesis === '1' ? azureRate(process.env.MANSUR_AZURE_MAX_USD_PER_MILLION) : undefined
  if (enableSynthesis === '1' && !rate) {
    console.error('Azure East US synthesis requires an approved USD rate ceiling.')
    process.exitCode = 1
    return
  }
  const azureSttRate = hourlyRate(process.env.MANSUR_AZURE_STT_MAX_USD_PER_HOUR)
  const elevenSttRate = hourlyRate(process.env.MANSUR_ELEVEN_STT_MAX_USD_PER_HOUR)
  const elevenTtsRate = elevenCharacterRate(process.env.MANSUR_ELEVEN_TTS_MAX_USD_PER_MILLION)
  if ((enableAzureStt === '1' && !azureSttRate) || (enableElevenStt === '1' && !elevenSttRate) || (enableElevenTts === '1' && !elevenTtsRate)) {
    console.error('Enabled speech providers require explicit approved USD rate ceilings.')
    process.exitCode = 1
    return
  }
  let password = passwordFromStdin === '1' ? undefined : process.env.MANSUR_LOCAL_PASSWORD
  if (passwordFromStdin !== '1' && !validLocalPassword(password)) {
    console.error('MANSUR_LOCAL_PASSWORD: use a passphrase of 16–256 characters.')
    process.exitCode = 1
    return
  }
  let openAIKey: string | undefined
  let azureKey: string | undefined
  let elevenKey: string | undefined
  let braveKey: string | undefined
  let telegramKey: string | undefined
  const count = Number(useOpenAI) + Number(useAzure) + Number(useEleven) + Number(useBrave) + Number(useTelegram)
  if (count || passwordFromStdin === '1') {
    try {
      const credentials = passwordFromStdin === '1' ? await readLaunchCredentials(process.stdin, count, useTelegram) : undefined
      if (credentials) password = credentials.password
      const keys = credentials?.keys ?? await readServiceKeys(process.stdin, count, useTelegram)
      openAIKey = useOpenAI ? keys.shift() : undefined
      azureKey = useAzure ? keys.shift() : undefined
      elevenKey = useEleven ? keys.shift() : undefined
      braveKey = useBrave ? keys.shift() : undefined
      telegramKey = useTelegram ? keys.shift() : undefined
    } catch {
      console.error('The credential input was missing or invalid. Check the enabled providers and the launcher.')
      process.exitCode = 1
      return
    }
  }
  if (!validLocalPassword(password)) return
  const router = new ModelRouter(new MockProvider(), Object.keys(tariffs).map((id) => ({
    id, provider: 'openai', client: openAIKey && enableCloud === '1' ? new OpenAIProvider(openAIKey, id) : null,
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
  let voice: VoiceSessionManager
  let memory: Memory | undefined
  let gateway: RemoteGateway | undefined
  let remoteServer: ReturnType<typeof integrationApi> | undefined
  let telegram: TelegramChannel | undefined
  let stopping = false
  const backup = connectedBackup(stop)
  const server = integrationApi({
    core: () => core, voice: () => voice, password, files, backup, gateway: () => gateway,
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
    const eleven = elevenKey ? new ElevenLabsVoice(elevenKey, 'wbGUrCE6cHpRbU9idaMy') : undefined
    voice = new VoiceSessionManager(memory, {
      stt: openAIKey && enableTranscription === '1' ? new OpenAITranscription(openAIKey) : undefined,
      tts: azureKey && rate ? { provider: new AzureSpeech(azureKey), nanosPerCharacter: rate } : undefined,
      azureStt: azureKey && enableAzureStt === '1' && azureSttRate ? { provider: new AzureTranscription(azureKey), nanosPerSecond: azureSttRate } : undefined,
      elevenStt: eleven && enableElevenStt === '1' && elevenSttRate ? { provider: eleven, nanosPerSecond: elevenSttRate } : undefined,
      elevenTts: eleven && enableElevenTts === '1' && elevenTtsRate ? { provider: eleven, nanosPerCharacter: elevenTtsRate } : undefined,
    })
    core = new MansurCore(memory, router, undefined, () => voice.availability(),
      new InternetTools(undefined, braveKey ? { token: braveKey, rateNanos: braveRate } : undefined, connectedPdf(), {docx:connectedDocx(),render:renderHtml}))
    const origin = remoteOrigin(process.env.MANSUR_REMOTE_ORIGIN)
    gateway = new RemoteGateway(memory, password, origin, useTelegram)
    if (origin) {
      const listener = integrationApi({ core: () => core, voice: () => voice, password, files, gateway: () => gateway, remote: true })
      remoteServer = listener
      await new Promise<void>((done, reject) => {
        listener.once('error', reject)
        listener.listen(8788, HOST, done)
      })
    }
    if (telegramKey) {
      telegram = new TelegramChannel({ gateway, memory, core, voice, wire: new TelegramBotApi(telegramKey),
        auditVoice: (stage, code) => console.info('[mansur] telegram_voice', stage, code),
      })
      telegram.start()
    }
    core.autonomy.start()
    console.info(`MANSUR AI OS · http://${HOST}:${port} · ${enableCloud === '1' ? 'OpenAI enabled' : 'mock'}`)
  } catch (error) {
    memory?.close()
    if (process.connected) process.disconnect()
    server.close()
    remoteServer?.close()
    const taken = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
    console.error(taken ? 'Loopback port 8787 or 8788 is already in use.' : 'MANSUR startup failed. Check the build, gateway configuration and data directory.')
    process.exitCode = 1
    return
  }

  function stop() {
    if (stopping) return
    stopping = true
    remoteServer?.close()
    remoteServer?.closeAllConnections()
    server.close(() => void Promise.all([core?.stop(), voice?.stop(), telegram?.stop()]).then(() => memory?.close()).catch(() => {
      process.exitCode = 1
    }).finally(() => { if (process.connected) process.disconnect() }))
    server.closeAllConnections()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  if (process.connected) process.send?.({ backup: 'ready' }, () => {})
}

await main()
