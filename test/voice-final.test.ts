import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { MansurCore } from '../server/core.ts'
import { Memory } from '../server/memory.ts'
import { PublicReply, publicReply } from '../server/public-reply.ts'
import { ModelRouter } from '../server/providers/router.ts'
import type { MeteredProvider } from '../server/providers/model.ts'
import { guardVoiceClaim } from '../server/voice-claims.ts'
import { voiceReservation } from '../server/voice/tariffs.ts'
import { voiceCommand } from '../src/voice/commands.ts'
import { listenForWakeWord } from '../src/voice/experimental/wakeWord.ts'
import { defaultVoice } from '../shared/voice.ts'

const owner = { userId: 'local-owner', deviceId: 'loopback', channel: 'local-web' } as const
const signal = new AbortController().signal

test('natural commands depend on the complete utterance and pause context', () => {
  for (const [phrase, expected] of [
    ['Көп аяқта. Диалогті аяқта', 'stop'],
    ['көп аяқта диалогті аяқта', 'stop'],
    ['Көп аяқта', 'clarify'],
    ['Кешір. Диалогті аяқта! Мансұр, диалогты аякта.', 'stop'],
    ['Диалогті аяқта, диалогті аяқта', 'stop'],
    ['Закрой диалог. Необходимо продолжить.', undefined],
    ['Закрой диалог. Возобнови разговор.', 'clarify'],
    ['ой, закончи беседу.', 'stop'],
    ['Мансур, закончи этот разговор, пожалуйста.', 'stop'],
    ['Мансур диалогты аякта', 'stop'],
    ['Перестань читать!', 'stop-speech'],
    ['Мансұр, жауапты токтат', 'stop-speech'],
    ['поставь разговор на паузу', 'pause'],
    ['Мансұр, үзіліс жаса', 'pause'],
    ['возобнови голосовой сеанс', 'resume'],
    ['әңгімені жалгастыр', 'resume'],
    ['отключи микрофон', 'mic-off'],
    ['Мансур, микрофонды ошір', 'mic-off'],
    ['скажи ещё раз', 'replay'],
    ['қайта айт', 'replay'],
    ['сделай громче', 'louder'],
    ['ақырын сөйле', 'quieter'],
    ['ускорь речь', 'faster'],
    ['сөйлеу жылдамдығын азайт', 'slower'],
    ['Мансур, остановись', 'clarify'],
    ['Мансұр, тоқта!', 'clarify'],
  ] as const) assert.equal(voiceCommand(phrase), expected, phrase)
  assert.equal(voiceCommand('продолжай'), undefined)
  assert.equal(voiceCommand('продолжай', true), 'resume')
  assert.equal(voiceCommand('жалғастыр', true), 'resume')
  for (const phrase of ['не выключи микрофон', 'микрофонды өшірме', 'закрой диалог?', 'мансұр, «үзіліс жаса»',
    'скажи, как отключить микрофон', 'поясни команду отключи микрофон', 'выключи микрофон и очнись',
    'Я процитирую. Диалогті аяқта.', 'Диалогті аяқта. Тек әзіл.', 'Көп аяқта. Диалогті аяқтама.',
    'не заверши диалог. Заверши диалог', 'Обсудим команду. Диалогті аяқта.', '«Көп аяқта. Диалогті аяқта»',
    'если скажу повтори ответ', 'пауза: 10 секунд']) assert.equal(voiceCommand(phrase), undefined, phrase)
})

test('private markup is dropped across delta boundaries or incomplete replies', () => {
  const filter = new PublicReply()
  const output = ['İ Қазақша. <Th', 'INK>private-1 <analy', 'sis>private-2</analysis>', '</think> 15.02.2026',
    '<|channel|>anal', 'ysis<|message|>private-3<|end|>', '<|channel|>final<|message|> · 1 250 KZT',
    '[reason', 'ing]unfinished'].map((part) => filter.push(part)).join('')
  assert.equal(output, 'İ Қазақша.  15.02.2026 · 1 250 KZT')
  assert.equal(publicReply('Excel [A1] < 15'), 'Excel [A1] < 15')
  assert.equal(publicReply('Знак <'), 'Знак <')
  assert.equal(publicReply('<analysis>secret</think>still private'), '')
})

test('model deltas, history, context and TTS lookup omit private reasoning', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const core = new MansurCore(memory, new ModelRouter({
    async *stream() { yield '<thi'; yield 'nk>SYNTHETIC_PRIVATE</think>Жауап: 9 KZT.' },
  }))
  const { id: conversationId } = core.create(owner)
  const turnId = randomUUID()
  const deltas: string[] = []
  await core.run(owner, { conversationId, turnId, locale: 'kk', text: 'Сынақ' }, signal, (event) => {
    if (event.type === 'delta') deltas.push(event.delta)
  })
  assert.equal(deltas.join(''), 'Жауап: 9 KZT.')
  assert.equal(memory.getTurn(conversationId, turnId)?.output, 'Жауап: 9 KZT.')
  const older = randomUUID()
  memory.start(owner.userId, conversationId, older, 'Ескі сұрақ', 'kk', 'test')
  memory.finish(conversationId, older, '<analysis>LEGACY_PRIVATE</analysis>Сақталған жауап', 'completed', null)
  assert.doesNotMatch(JSON.stringify(core.detail(owner, conversationId)), /LEGACY_PRIVATE|SYNTHETIC_PRIVATE/)
  assert.doesNotMatch(JSON.stringify(memory.context(conversationId)), /LEGACY_PRIVATE/)
  assert.equal(memory.voiceReply(owner.userId, conversationId, older).output, 'Сақталған жауап')
})

test('adaptive voice generation reserves exactly the affordable cap without changing limits', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const modelId = 'gpt-6.1-terra'
  const limits = { requestCents: 1, dayCents: 100, monthCents: 500 }
  memory.billing.setLimits(owner.userId, limits)
  memory.setVoiceSettings(owner.userId, { ...defaultVoice, enabled: true, stt: 'azure', language: 'kk', azureAudioConsent: true })
  memory.setCloudConsentMode(owner.userId, 'always')
  let calls = 0
  const model: MeteredProvider = {
    async countInput() { return 200 },
    async *stream({ maxOutputTokens }, accounting) {
      calls++
      assert.equal(maxOutputTokens, 200)
      assert.equal(memory.billing.report(owner.userId).pendingNanos, 1_500_000)
      accounting?.onUsage({ input: 200, cached: 0, cacheWrite30m: 0, cacheWrite12h: 0, output: 20, reasoning: 0 })
      yield 'Короткий ответ.'
    },
  }
  const core = new MansurCore(memory, new ModelRouter(model, [{ id: modelId, provider: 'openai', client: model }]))
  const conversationId = core.create(owner, modelId, true).id
  const stt = (cost: number) => {
    const id = randomUUID()
    memory.beginVoiceOperation(owner.userId, conversationId, id, 'stt', true, null, voiceReservation('stt', id, cost, 'test'))
    memory.finishVoiceOperation(owner.userId, conversationId, id, 'ready', { costNanos: cost }, 'Сынақ')
    return id
  }
  const run = (voiceSession: string) => core.run(owner, {
    conversationId, turnId: randomUUID(), locale: 'ru', text: 'Тест', voiceSession, handsFree: true,
  }, signal, () => {})
  await run(stt(8_500_000))
  await assert.rejects(run(stt(9_100_000)), { code: 'budget_limit', budget: {
    stage: 'text', scope: 'request', requiredNanos: 980_000, availableNanos: 900_000,
  } })
  assert.equal(calls, 1)
  assert.deepEqual({ ...memory.billing.report(owner.userId).limits }, limits)
})

test('experimental wake word requires opt-in and locally installed recognition, with exact name match and cleanup', async () => {
  let availability = 'downloadable'
  let starts = 0
  let stops = 0
  class OfflineFixture extends EventTarget {
    processLocally = false
    lang = ''
    continuous = false
    interimResults = false
    static async available(options: { langs: string[]; processLocally: true }) {
      assert.deepEqual(options, { langs: ['kk-KZ'], processLocally: true })
      return availability
    }
    start() {
      starts++
      assert.equal(this.processLocally, true)
      assert.equal(this.lang, 'kk-KZ')
      for (const [transcript, isFinal] of [['Сәлем, Мансұр!', true], ['Мансұр', false], ['Мансұр!', true]] as const) {
        this.dispatchEvent(Object.assign(new Event('result'), { resultIndex: 0, results: [{ 0: { transcript }, isFinal }] }))
      }
    }
    abort() { stops++ }
  }
  assert.equal(await listenForWakeWord(OfflineFixture, 'kk-KZ', signal, false), false)
  assert.equal(await listenForWakeWord(OfflineFixture, 'kk-KZ', signal, true), false)
  assert.equal(starts, 0)
  availability = 'available'
  assert.equal(await listenForWakeWord(OfflineFixture, 'kk-KZ', signal, true), true)
  assert.equal(starts, 1)
  assert.equal(stops, 1)
})


test('false voice-action promises never enter the public voice reply or TTS text', async (t) => {
  const memory = new Memory(':memory:')
  t.after(() => memory.close())
  const core = new MansurCore(memory, new ModelRouter({
    async *stream() { yield 'Хорошо, я заве'; yield 'ршил голосовой диалог.' },
  }))
  const conversationId = core.create(owner).id
  memory.setVoiceSettings(owner.userId, { ...defaultVoice, enabled: true })
  const session = randomUUID()
  memory.beginVoiceOperation(owner.userId, conversationId, session, 'stt', false, null)
  memory.finishVoiceOperation(owner.userId, conversationId, session, 'ready', undefined, 'Есть ли способ выключить микрофон?')
  const turnId = randomUUID()
  const deltas: string[] = []
  await core.run(owner, { conversationId, turnId, locale: 'ru', text: 'Есть ли способ выключить микрофон?', voiceSession: session, handsFree: true },
    signal, (event) => { if (event.type === 'delta') deltas.push(event.delta) })
  assert.match(deltas.join(''), /^Голосовым сеансом управляет приложение/)
  assert.equal(memory.voiceReply(owner.userId, conversationId, turnId).output, deltas.join(''))
  assert.equal(guardVoiceClaim('Жақсы, диалог аяқталды.', 'kk').startsWith('Дауыстық сеансты қолданба басқарады.'), true)
  assert.equal(guardVoiceClaim('Фраза «Я завершил диалог» состоит из трёх слов.', 'ru'), 'Фраза «Я завершил диалог» состоит из трёх слов.')
})
