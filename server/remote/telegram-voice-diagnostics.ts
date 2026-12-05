import type { ErrorCode, Locale } from '../../shared/protocol.ts'
import { CoreError } from '../errors.ts'

export type TelegramVoiceStage = 'metadata' | 'file_id' | 'get_file' | 'file_path' | 'download' | 'ogg' | 'decoder' | 'decode' |
  'wav' | 'stt' | 'dialogue' | 'text_delivery' | 'tts' | 'audio_delivery'
type DiagnosticCode = ErrorCode | 'decoder_permission' | 'decoder_unavailable' | 'cancelled'
export type TelegramVoiceAudit = (stage: TelegramVoiceStage, code: DiagnosticCode | 'ok') => void

const stages: Record<TelegramVoiceStage, Record<Locale, string>> = {
  metadata: { ru: 'Проверка голосового сообщения', kk: 'Дауыс хабарламасын тексеру' },
  file_id: { ru: 'Проверка идентификатора Telegram', kk: 'Telegram идентификаторын тексеру' },
  get_file: { ru: 'Получение сведений о файле от Telegram', kk: 'Telegram-нан файл мәліметін алу' },
  file_path: { ru: 'Проверка пути файла Telegram', kk: 'Telegram файл жолын тексеру' },
  download: { ru: 'Загрузка аудио из Telegram', kk: 'Telegram-нан аудио жүктеу' },
  ogg: { ru: 'Проверка контейнера Ogg Opus', kk: 'Ogg Opus контейнерін тексеру' },
  decoder: { ru: 'Загрузка локального декодера Opus', kk: 'Жергілікті Opus декодерін жүктеу' },
  decode: { ru: 'Декодирование Opus', kk: 'Opus декодтау' },
  wav: { ru: 'Подготовка PCM WAV для распознавания', kk: 'Тану үшін PCM WAV дайындау' },
  stt: { ru: 'Распознавание речи', kk: 'Сөйлеуді тану' },
  dialogue: { ru: 'Подготовка текстового ответа', kk: 'Мәтіндік жауап дайындау' },
  text_delivery: { ru: 'Отправка текста в Telegram', kk: 'Мәтінді Telegram-ға жіберу' },
  tts: { ru: 'Синтез речи', kk: 'Дауысты синтездеу' },
  audio_delivery: { ru: 'Отправка озвучивания в Telegram', kk: 'Дыбысталған жауапты Telegram-ға жіберу' },
}

const reasons: Partial<Record<DiagnosticCode, Record<Locale, string>>> = {
  voice_audio: { ru: 'Формат или структура аудио не прошли проверку.', kk: 'Аудио пішімі немесе құрылымы тексеруден өтпеді.' },
  voice_length: { ru: 'Размер или длительность записи вне допустимых пределов.', kk: 'Жазба өлшемі немесе ұзақтығы рұқсат етілген шектен тыс.' },
  body_limit: { ru: 'Объём данных превысил допустимый предел.', kk: 'Дерек көлемі рұқсат етілген шектен асты.' },
  voice_empty: { ru: 'Распознавание или озвучивание вернуло пустой результат.', kk: 'Тану немесе дыбыстау бос нәтиже қайтарды.' },
  voice_disabled: { ru: 'Голос или выбранный провайдер выключен в MANSUR.', kk: 'MANSUR-да дауыс немесе таңдалған провайдер өшірулі.' },
  voice_consent: { ru: 'Требуется разрешение на голосовую операцию.', kk: 'Дауыс операциясына рұқсат керек.' },
  voice_session: { ru: 'Сеанс распознавания недоступен или уже использован.', kk: 'Тану сеансы қолжетімсіз немесе бұрын қолданылған.' },
  cloud_consent: { ru: 'Требуется согласие на облачный запрос.', kk: 'Бұлттық сұрауға келісім керек.' },
  forbidden: { ru: 'Недостаточно разрешений.', kk: 'Рұқсат жеткіліксіз.' },
  invalid_request: { ru: 'Сервис или MANSUR отклонил параметры запроса.', kk: 'Қызмет немесе MANSUR сұрау параметрлерін қабылдамады.' },
  budget_limit: { ru: 'Сработал финансовый лимит.', kk: 'Қаржылық шек іске қосылды.' },
  backup_finance: { ru: 'Сначала нужно сверить финансовый журнал.', kk: 'Алдымен қаржы журналын салыстырып тексеріңіз.' },
  price_unknown: { ru: 'Тариф провайдера не подтверждён.', kk: 'Провайдер тарифі расталмаған.' },
  provider_auth: { ru: 'Сервис отклонил авторизацию.', kk: 'Қызмет авторизацияны қабылдамады.' },
  provider_quota: { ru: 'Сервис сообщил об исчерпании квоты.', kk: 'Қызмет квотаның біткенін хабарлады.' },
  provider_model: { ru: 'Выбранная модель или голос недоступны.', kk: 'Таңдалған модель немесе дауыс қолжетімсіз.' },
  provider_rate_limit: { ru: 'Сервис ограничил частоту запросов.', kk: 'Қызмет сұраулар жиілігін шектеді.' },
  provider_connection: { ru: 'Не удалось получить ответ по сети.', kk: 'Желі арқылы жауап алу мүмкін болмады.' },
  provider_json_invalid: { ru: 'Ответ сервиса имеет неверный формат.', kk: 'Қызмет жауабының пішімі қате.' },
  provider_unavailable: { ru: 'Сервис не смог обработать запрос.', kk: 'Қызмет сұрауды өңдей алмады.' },
  provider_empty: { ru: 'Сервис вернул пустой ответ.', kk: 'Қызмет бос жауап қайтарды.' },
  provider_incomplete: { ru: 'Модель не завершила текстовый ответ.', kk: 'Модель мәтіндік жауапты аяқтамады.' },
  output_token_limit: { ru: 'Модель достигла лимита выходных токенов.', kk: 'Модель шығыс токендерінің шегіне жетті.' },
  response_limit: { ru: 'Ответ превысил допустимый размер.', kk: 'Жауап рұқсат етілген өлшемнен асты.' },
  timeout: { ru: 'Истекло время ожидания.', kk: 'Күту уақыты аяқталды.' },
  busy: { ru: 'MANSUR уже выполняет другую операцию.', kk: 'MANSUR басқа операцияны орындап жатыр.' },
  decoder_permission: { ru: 'Node.js заблокировал операцию декодера правилами доступа.', kk: 'Node.js қатынау ережелері декодер операциясын бұғаттады.' },
  decoder_unavailable: { ru: 'Локальный декодер не загрузился. Проверьте установку зависимостей.', kk: 'Жергілікті декодер жүктелмеді. Тәуелділіктердің орнатылуын тексеріңіз.' },
}

export class TelegramVoiceFailure extends Error {
  readonly stage: TelegramVoiceStage
  readonly code: DiagnosticCode
  constructor(stage: TelegramVoiceStage, code: DiagnosticCode) {
    super(stage + '/' + code)
    this.stage = stage
    this.code = code
  }
}

export async function voiceStage<T>(stage: TelegramVoiceStage, signal: AbortSignal, audit: TelegramVoiceAudit | undefined,
  work: () => T | Promise<T>): Promise<T> {
  try {
    signal.throwIfAborted()
    const result = await work()
    audit?.(stage, 'ok')
    return result
  } catch (error) {
    if (error instanceof TelegramVoiceFailure) throw error
    const permission = (stage === 'decoder' || stage === 'decode') &&
      error instanceof Error && 'code' in error && error.code === 'ERR_ACCESS_DENIED'
    const code = signal.aborted ? 'cancelled' : permission ? 'decoder_permission' : error instanceof CoreError ? error.code :
      stage === 'decoder' ? 'decoder_unavailable' : stage === 'decode' ? 'voice_audio' : 'server_error'
    audit?.(stage, code)
    throw new TelegramVoiceFailure(stage, code)
  }
}

export function telegramVoiceMessage(failure: TelegramVoiceFailure, locale: Locale) {
  const { stage, code } = failure
  const prefix = stage === 'tts' || stage === 'audio_delivery' || stage === 'text_delivery'
    ? locale === 'kk' ? 'Мәтіндік жауап MANSUR ішінде сақталды. ' : 'Текстовый ответ сохранён в MANSUR. '
    : ''
  const reason = reasons[code]?.[locale] ?? (locale === 'kk'
    ? 'Кезең аяқталмады. Кодты үй компьютерінде тексеріңіз.' : 'Этап не завершён. Проверьте код на домашнем компьютере.')
  return prefix + stages[stage][locale] + ' · ' + reason + '\n' + stage + '/' + code
}
