import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { reportText } from '../agents/roles.ts'
import { channelAllows } from '../access.ts'
import type { MansurCore } from '../core.ts'
import { CoreError } from '../errors.ts'
import type { Memory } from '../memory.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'
import type { VoiceSessionManager } from '../voice/session.ts'
import { MAX_RECORD_SECONDS } from '../../shared/voice.ts'
import { MAX_MESSAGE, MOCK_MODEL, type ErrorCode, type Locale } from '../../shared/protocol.ts'
import { publicResearchPlan } from '../../shared/research-plan.ts'
import { privateTelegram, type ChannelAdapter, type RemoteGateway } from './gateway.ts'
import { telegramVoiceLimit, telegramWav } from './telegram-audio.ts'
import type { TelegramTransport, TelegramUpdate, TelegramVoice } from './telegram-api.ts'
import { TelegramVoiceFailure, telegramVoiceMessage, voiceStage, type TelegramVoiceAudit } from './telegram-voice-diagnostics.ts'

const notices: Record<string, string> = {
  report: 'Отчёт готов / Есеп дайын', change: 'Источник изменился / Дереккөз өзгерді',
  condition: 'Условие мониторинга выполнено / Бақылау шарты орындалды',
  unavailable: 'Источник недоступен / Дереккөз ашылмады', missed: 'Запуск пропущен / Іске қосу өткізілді',
  failed: 'Проверьте ошибку или бюджет задачи / Тапсырма қатесін немесе бюджетін тексеріңіз',
}

const labels = {
  kk: { linked: 'Байланыстыру сұрауы жіберілді. Оны үй компьютерінде растаңыз.', saved: 'Нәтиже MANSUR ішінде сақталды.',
    draft: 'Кесте жобасы сақталды. MANSUR браузерінде қарап, бекітіңіз.', propose: 'Агенттер ұсынылды. MANSUR ішінде растаңыз немесе /agent пәрменін қолданыңыз.',
    busy: 'Тапсырма орындалып жатыр.', stop: 'Апаттық тоқтату қосылды.', cancel: 'Тоқтату сұрауы жіберілді.', fail: 'Сұрау орындалмады. MANSUR тексеріңіз.',
    budget: 'Бюджет немесе қаржылық салыстыру рұқсат бермеді.', consent: 'Қажетті рұқсат жоқ. Оны үй компьютерінде тексеріңіз.',
    owner: 'Иесінің шешімі қажет.', status: 'Агенттер', held: 'Резерв', spent: 'Айлық шығын', halt: 'тоқтатылды', ready: 'қолжетімді' },
  ru: { linked: 'Запрос на привязку отправлен. Подтвердите его на домашнем компьютере.', saved: 'Результат сохранён в MANSUR.',
    draft: 'Проект расписания сохранён. Проверьте и утвердите его в браузере MANSUR.', propose: 'Предложены агенты. Подтвердите в MANSUR или используйте /agent.',
    busy: 'Задача выполняется.', stop: 'Аварийная остановка включена.', cancel: 'Запрос на отмену отправлен.', fail: 'Запрос не выполнен. Проверьте MANSUR.',
    budget: 'Запрос остановлен бюджетом или необходимостью финансовой сверки.', consent: 'Требуется разрешение. Проверьте его на домашнем компьютере.',
    owner: 'Требуется решение владельца.', status: 'Агенты', held: 'Резерв', spent: 'Расход за месяц', halt: 'остановлены', ready: 'доступны' },
} as const

type Bound = NonNullable<ReturnType<RemoteGateway['telegramPrincipal']>>
const language = (text: string, fallback?: string): Locale =>
  /[ӘәҒғҚқҢңӨөҰұҮүҺһІі]/u.test(text) || /^kk(?:[-_]|$)/iu.test(fallback ?? '') ? 'kk' : 'ru'
const group = (signal: AbortSignal, other?: AbortSignal) => other ? AbortSignal.any([signal, other]) : signal
const errorCode = (error: unknown): ErrorCode => error instanceof CoreError ? error.code : 'server_error'
function safeOutput(text: string) {
  try { assertNoMemorySecrets(text); return text } catch { return '' }
}

export class TelegramChannel implements ChannelAdapter<TelegramUpdate> {
  readonly #gateway: RemoteGateway
  readonly #memory: Memory
  readonly #core: MansurCore
  readonly #voice: VoiceSessionManager
  readonly #wire: TelegramTransport
  readonly #now: () => number
  readonly #decode: typeof telegramWav
  readonly #auditVoice?: TelegramVoiceAudit
  #startedAt: number
  #runner?: { abort: AbortController; finished: Promise<void> }
  #active?: { abort: AbortController; finished: Promise<void> }

  constructor(options: { gateway: RemoteGateway; memory: Memory; core: MansurCore; voice: VoiceSessionManager; wire: TelegramTransport;
    now?: () => number; decode?: typeof telegramWav; auditVoice?: TelegramVoiceAudit }) {
    this.#gateway = options.gateway
    this.#memory = options.memory
    this.#core = options.core
    this.#voice = options.voice
    this.#wire = options.wire
    this.#now = options.now ?? Date.now
    this.#startedAt = this.#now()
    this.#decode = options.decode ?? telegramWav
    this.#auditVoice = options.auditVoice
  }

  start() {
    if (this.#runner || !this.#gateway.telegram) return
    this.#startedAt = this.#now()
    const abort = new AbortController()
    const finished = this.#poll(abort.signal)
    this.#runner = { abort, finished }
  }

  async stop() {
    this.#runner?.abort.abort()
    this.#active?.abort.abort()
    await Promise.all([this.#runner?.finished, this.#active?.finished])
    this.#runner = undefined
  }

  async idle() { await this.#active?.finished }

  async #poll(signal: AbortSignal) {
    let retry = 3_000
    while (!signal.aborted) {
      try {
        await this.flush(signal)
        const updates = await this.#wire.poll(this.#memory.remote.offset(this.#now()), signal)
        this.#gateway.pollStatus('polling')
        retry = 3_000
        for (const update of updates.filter((value) => Number.isSafeInteger(value?.update_id))
          .sort((a, b) => a.update_id - b.update_id)) await this.accept(update, signal)
        await delay(100, undefined, { signal })
      } catch {
        if (!signal.aborted) {
          this.#gateway.pollStatus('error')
          await delay(retry, undefined, { signal }).catch(() => {})
          retry = Math.min(retry * 2, 60_000)
        }
      }
    }
  }

  async flush(signal: AbortSignal) {
    const entry = this.#memory.remote.telegram(this.#now())
    if (!entry?.user || !entry.chat) return
    const bound = this.#gateway.telegramPrincipal(entry.user, entry.chat)
    if (!bound || !entry.flags.notify) return
    const after = this.#memory.remote.telegramNoticeFloor(entry.id)
    for (const { id, kind } of this.#memory.remote.notices(after, entry.id)) {
      if (signal.aborted || !channelAllows(bound.principal, 'notify')) return
      if (!this.#memory.remote.claimNotice(entry.id, id)) continue
      const message = notices[kind]
      if (message) await this.#send(bound, message + ' · MANSUR', signal)
    }
    const owner = bound.principal.userId
    const reports = this.#memory.accountability
    for (const report of reports.pending(owner, entry.id)) {
      if (signal.aborted || !channelAllows(bound.principal, 'notify') || this.#memory.agents.halted(owner)) return
      if (!reports.claim(owner, report.id, entry.id)) continue
      const { completed,failed,critical } = report.summary
      const day = report.cadence === 'daily'
      const kk = report.locale === 'kk'
      const title = kk ? day ? 'Күндік есеп' : 'Апталық есеп' : day ? 'Ежедневный отчёт' : 'Еженедельный отчёт'
      const result = kk ? `Аяқталған ${completed} · қате ${failed} · күрделі оқиға ${critical}` :
        `Завершено ${completed} · ошибок ${failed} · критических инцидентов ${critical}`
      await this.#send(bound, `${title} · MANSUR\n${result}`, signal)
    }
  }

  async #send(bound: Bound, message: string, signal: AbortSignal) {
    const chat = bound.device.chat
    if (!chat || signal.aborted) return
    const authorized = group(signal, bound.principal.signal)
    if (!authorized.aborted) await this.#wire.send(chat, message, authorized)
  }

  async accept(update: TelegramUpdate, signal: AbortSignal) {
    const now = this.#now()
    if (signal.aborted || !this.#gateway.telegram || !Number.isSafeInteger(update.update_id) || update.update_id < 0 ||
      !this.#memory.remote.claimUpdate(update.update_id, now)) return
    const msg = update.message
    const from = msg?.from?.id
    const chat = msg?.chat?.id
    if (!msg || !privateTelegram(from, chat, msg.chat?.type) || msg.from?.is_bot || msg.sender_chat || msg.forward_origin || msg.via_bot ||
      typeof msg.date !== 'number' || msg.date * 1000 < Math.max(this.#startedAt - 1000, now - 5 * 60_000) ||
      msg.date * 1000 > now + 60_000 || (msg.text !== undefined && typeof msg.text !== 'string')) return
    const text = msg.text?.trim() ?? ''
    const locale = language(text, msg.from?.language_code)
    const t = labels[locale]
    if (text.startsWith('/link ')) {
      if (this.#gateway.telegramCandidate(text.slice(6), from, from)) await this.#wire.send(from, t.linked + '\nID · ' + from, signal)
      return
    }
    const bound = this.#gateway.telegramPrincipal(from, from)
    if (!bound) return
    if (text === '/report') {
      const history = this.#memory.detail(bound.principal.userId, bound.conversation)
      const last = history?.turns.findLast((turn) => turn.agentTaskId && turn.status === 'completed')
      const report = last && channelAllows(bound.principal, 'shareResults') ? safeOutput(last.output.slice(0, 2500) + '\n' +
        (last.researchSources ?? []).filter(({ read }) => read).map(({ url }) => url).slice(0, 4).join('\n')) : ''
      await this.#send(bound, report || (last ? t.saved : t.fail), signal)
      return
    }
    if (text === '/stop' || text === '/cancel' || text === '/status' || text === '/budget') {
      if (text === '/status' || text === '/budget') {
        const view = this.#core.agents.view(bound.principal)
        const money = (nanos: number) => (nanos / 1e9).toFixed(6)
        const active = view.active && this.#memory.agents.progress(bound.principal.userId, view.active)
        const stage = active && active.role && active.phase ? '\n' + active.role.toUpperCase() + ' · ' + active.phase : ''
        await this.#send(bound, `${t.status} · ${view.halted ? t.halt : t.ready}\n${t.spent} ${money(view.ownerCost.spent)} USD · ${t.held} ${money(view.ownerCost.held)} USD${stage}`, signal)
        return
      }
      this.#active?.abort.abort()
      const active = this.#core.agents.view(bound.principal).active
      if (text === '/stop') this.#core.agents.control(bound.principal, { action: 'stop', confirmed: true })
      else if (active) this.#core.agents.control(bound.principal, { action: 'cancel', id: active })
      await this.#send(bound, text === '/stop' ? t.stop : t.cancel, signal)
      return
    }
    if ((!text && !msg.voice) || text.length > MAX_MESSAGE || text.startsWith('/') && !text.startsWith('/agent ')) return
    if (this.#active) { await this.#send(bound, t.busy, signal); return }
    const abort = new AbortController()
    const linked = AbortSignal.any([signal, abort.signal, bound.principal.signal])
    const configuredLanguage = msg.voice ? this.#memory.voiceSettings(bound.principal.userId).language : 'auto'
    let replyLocale = configuredLanguage === 'auto' ? locale : configuredLanguage
    const finished = this.#answer(bound, text, msg.voice, replyLocale, linked, (changed) => { replyLocale = changed }).catch(async (error) => {
      if (linked.aborted) return
      if (error instanceof TelegramVoiceFailure) {
        await this.#send(bound, telegramVoiceMessage(error, replyLocale), linked).catch(() => {})
        return
      }
      const code = errorCode(error)
      const response = code === 'budget_limit' || code === 'backup_finance' ? t.budget :
        code === 'cloud_consent' || code === 'voice_consent' || code === 'internet_consent' || code === 'forbidden' ? t.consent : t.fail
      await this.#send(bound, response, linked).catch(() => {})
    }).finally(() => { this.#active = undefined })
    this.#active = { abort, finished }
  }

  async #answer(bound: Bound, text: string, voice: TelegramVoice | undefined, locale: Locale, signal: AbortSignal, onLanguage: (value: Locale) => void) {
    const { principal, conversation, device } = bound
    const { userId } = principal
    if (!this.#memory.find(userId, conversation)) throw new CoreError('not_found')
    let voiceSession: string | undefined
    if (voice) {
      await voiceStage('metadata', signal, this.#auditVoice, () => {
        if (!channelAllows(principal, 'voice')) throw new CoreError('voice_consent')
        if (!this.#voice.report(principal).settings.enabled) throw new CoreError('voice_disabled')
        if (!Number.isSafeInteger(voice.duration) || voice.duration < 1 || voice.duration > MAX_RECORD_SECONDS ||
          (voice.file_size !== undefined && (!Number.isSafeInteger(voice.file_size) || voice.file_size <= 0 ||
            voice.file_size > telegramVoiceLimit))) throw new CoreError('voice_length')
      })
      const { bytes, verifiedSize } = await this.#wire.download(voice.file_id, signal, this.#auditVoice, voice.file_size)
      try {
        const wav = await this.#decode(bytes, signal, this.#auditVoice, { verifiedSize, durationSeconds: voice.duration })
        try {
          const spoken = await voiceStage('stt', signal, this.#auditVoice, () =>
            this.#voice.transcribe(principal, conversation, randomUUID(), wav, signal))
          voiceSession = spoken.session
          text = spoken.text
          locale = spoken.languages.length === 1 ? spoken.languages[0] : language(text, locale)
          onLanguage(locale)
        } finally { wav.fill(0) }
      } finally { bytes.fill(0) }
    }
    const validateText = () => {
      if (!text || text.includes('\0')) throw new CoreError('invalid_request')
      assertNoMemorySecrets(text)
    }
    if (!voiceSession && text.startsWith('/agent ')) {
      validateText()
      const goal = text.slice(7).trim()
      const prefs = this.#core.agents.preferences(principal)
      const wantsCloud = Object.values(prefs.models).some((id) => id !== MOCK_MODEL)
      if (wantsCloud) this.#memory.requireCloudConsent(userId, conversation, false)
      const web = channelAllows(principal, 'internet') && this.#memory.internetPolicy(userId).mode === 'auto'
      const id = randomUUID()
      const publicQuery = web ? publicResearchPlan(goal, locale)?.queries[0]?.target : undefined
      this.#core.agents.start(principal, { id, conversation, goal, locale, publicQuery, memory: false, cloud: wantsCloud,
        models: prefs.models, budgetCents: prefs.budgetCents })
      return this.#completedTask(bound, id, locale, signal)
    }
    const turnId = randomUUID()
    const reply = async () => {
      validateText()
      let issue: ErrorCode | undefined
      await this.#core.run(principal, { conversationId: conversation, turnId, text, locale, voiceSession, cloudConsent: false }, signal, (event) => {
        if (event.type === 'finished' && event.error) issue = event.error
      })
      signal.throwIfAborted()
      if (issue) throw new CoreError(issue)
      const turn = this.#memory.getTurn(conversation, turnId)
      if (!turn || turn.status !== 'completed' && !turn.agentTaskId) throw new CoreError('provider_incomplete')
      return turn
    }
    const turn = voice ? await voiceStage('dialogue', signal, this.#auditVoice, reply) : await reply()
    const t = labels[locale]
    if (turn.agentTaskId) return this.#completedTask(bound, turn.agentTaskId, locale, signal)
    const result = turn.status === 'completed' && channelAllows(principal, 'shareResults') ? safeOutput(turn.output) : ''
    const message = turn.scheduleDraft ? t.draft : turn.agentProposal ? t.propose : result || t.saved
    if (voice) await voiceStage('text_delivery', signal, this.#auditVoice, () => this.#send(bound, message, signal))
    else await this.#send(bound, message, signal)
    if (turn.scheduleDraft || turn.agentProposal) return
    if (result && voiceSession && channelAllows(principal, 'voice') && device.chat && this.#voice.report(principal).settings.autoplay) {
      const chat = device.chat
      const audio = await voiceStage('tts', signal, this.#auditVoice, () =>
        this.#voice.speak(principal, randomUUID(), { conversation, turn: turnId, automatic: true }, locale, signal))
      try {
        await voiceStage('audio_delivery', signal, this.#auditVoice, () => this.#wire.speak(chat, audio, signal))
      } finally { audio.audio.fill(0) }
    }
  }

  async #completedTask(bound: Bound, id: string, locale: Locale, signal: AbortSignal) {
    await this.#core.agents.waitFor(id)
    signal.throwIfAborted()
    const task = this.#core.agents.detail(bound.principal, id)
    if (!task.report) throw new CoreError(task.error ?? 'provider_unavailable')
    const t = labels[locale]
    const publicLinks = task.evidence.filter(({ source }) => source.read).map(({ source }) => source.url).slice(0, 4).join('\n')
    const result = channelAllows(bound.principal, 'shareResults') ? safeOutput(reportText(task.report, locale).slice(0, 2500) + '\n' + publicLinks) : ''
    await this.#send(bound, (task.report.needsOwner ? t.owner + '\n' : '') + (result || t.saved), signal)
  }
}
