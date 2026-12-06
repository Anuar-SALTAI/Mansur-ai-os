import type { ErrorCode, Locale } from '../../shared/protocol.ts'
import { CoreError } from '../errors.ts'

export type TelegramVoiceStage = 'metadata' | 'file_id' | 'get_file' | 'file_path' | 'download' | 'ogg' | 'decoder' | 'decode' |
  'wav' | 'stt' | 'dialogue' | 'text_delivery' | 'tts' | 'audio_delivery'
const oggReasons = {
  ogg_size_limit: { ru: 'Файл превышает предельный размер.', kk: 'Файл рұқсат етілген өлшемнен үлкен.' },
  ogg_page_header: { ru: 'Заголовок страницы Ogg неполный.', kk: 'Ogg бетінің тақырыбы толық емес.' },
  ogg_capture: { ru: 'Страница не начинается с сигнатуры OggS.', kk: 'Бет OggS қолтаңбасынан басталмайды.' },
  ogg_version: { ru: 'Версия контейнера Ogg не поддерживается.', kk: 'Ogg контейнерінің нұсқасына қолдау жоқ.' },
  ogg_flags: { ru: 'В заголовке страницы установлены неизвестные флаги.', kk: 'Бет тақырыбында белгісіз жалаушалар бар.' },
  ogg_bos: { ru: 'Флаг начала потока на неверной странице.', kk: 'Ағынның басталу жалаушасы қате бетте.' },
  ogg_serial: { ru: 'В файле обнаружено несколько потоков Ogg.', kk: 'Файлда бірнеше Ogg ағыны анықталды.' },
  ogg_sequence: { ru: 'Нарушен порядок страниц Ogg.', kk: 'Ogg беттерінің реті бұзылған.' },
  ogg_continuation: { ru: 'Флаг продолжения не соответствует границе пакета.', kk: 'Жалғастыру жалаушасы пакет шекарасына сай емес.' },
  ogg_lacing: { ru: 'Таблица сегментов страницы обрезана.', kk: 'Беттің сегмент кестесі үзіліп қалған.' },
  ogg_body: { ru: 'Размер сегментов выходит за пределы файла.', kk: 'Сегменттердің өлшемі файл шегінен асып тұр.' },
  ogg_crc: { ru: 'Контрольная сумма страницы не совпала.', kk: 'Беттің бақылау сомасы сәйкес келмейді.' },
  ogg_granule_header: { ru: 'Позиция окончания страницы заголовка должна равняться нулю.', kk: 'Тақырып бетінің соңғы орны нөл болуы керек.' },
  ogg_granule_undefined: { ru: 'На странице без завершённого пакета задана позиция.', kk: 'Аяқталған пакеті жоқ бетте орын көрсетілген.' },
  ogg_granule_missing: { ru: 'Для аудиостраницы отсутствует позиция сэмпла.', kk: 'Аудио бетінде үлгі орны көрсетілмеген.' },
  ogg_granule_negative: { ru: 'Позиция сэмпла имеет недопустимое отрицательное значение.', kk: 'Үлгі орнының теріс мәніне рұқсат жоқ.' },
  ogg_granule_start: { ru: 'Первая аудиопозиция меньше числа сэмплов на странице.', kk: 'Бірінші аудио орны беттегі үлгілер санынан аз.' },
  ogg_granule_delta: { ru: 'Разница позиций страниц не совпадает с длительностью пакетов.', kk: 'Бет орындарының айырмасы пакеттер ұзақтығына сай емес.' },
  ogg_granule_end: { ru: 'Конечная позиция выходит за границы последней аудиостраницы.', kk: 'Соңғы орын аудио бетінің шегінен тыс.' },
  ogg_eos_continuation: { ru: 'Последний пакет обрывается при завершении потока.', kk: 'Ағын аяқталғанда соңғы пакет үзіліп қалған.' },
  ogg_eos_unverified: { ru: 'У записи нет флага окончания, и Telegram не подтвердил её размер.', kk: 'Жазбаның аяқталу жалаушасы жоқ және Telegram оның өлшемін растаған жоқ.' },
  ogg_duration_mismatch: { ru: 'Длительность звука не совпадает с длительностью, указанной в Telegram.', kk: 'Дыбыстың ұзақтығы Telegram көрсеткен ұзақтыққа сәйкес емес.' },
  ogg_after_eos: { ru: 'После окончания потока обнаружены данные.', kk: 'Ағын аяқталғаннан кейін дерек бар.' },
  opus_head_magic: { ru: 'Заголовок OpusHead отсутствует.', kk: 'OpusHead тақырыбы жоқ.' },
  opus_head_size: { ru: 'Длина OpusHead недопустима.', kk: 'OpusHead ұзындығына рұқсат жоқ.' },
  opus_head_version: { ru: 'Версия заголовка Opus не поддерживается.', kk: 'Opus тақырыбының нұсқасына қолдау жоқ.' },
  opus_channels: { ru: 'Допустимы один или два канала.', kk: 'Бір не екі арнаға ғана рұқсат.' },
  opus_mapping: { ru: 'Схема каналов Opus не поддерживается.', kk: 'Opus арналарының сұлбасына қолдау жоқ.' },
  opus_tags_magic: { ru: 'Заголовок OpusTags отсутствует.', kk: 'OpusTags тақырыбы жоқ.' },
  opus_tags_length: { ru: 'Размер полей OpusTags некорректен.', kk: 'OpusTags өрістерінің өлшемі қате.' },
  opus_header_layout: { ru: 'Заголовок Opus размещён на неподходящей странице.', kk: 'Opus тақырыбы тиісті бетте орналаспаған.' },
  opus_empty_packet: { ru: 'В аудио обнаружен пустой пакет вне допустимого окончания.', kk: 'Аудиода рұқсат етілген аяқталудан тыс бос пакет бар.' },
  opus_packet_size: { ru: 'Пакет превышает размер входного буфера декодера.', kk: 'Пакет декодердің кіріс буферінен үлкен.' },
  opus_packet_duration: { ru: 'Длительность Opus-пакета недопустима.', kk: 'Opus пакетінің ұзақтығына рұқсат жоқ.' },
  opus_decode_limit: { ru: 'Заявленное число сэмплов превышает лимит декодирования.', kk: 'Көрсетілген үлгілер саны декодтау шегінен асады.' },
  opus_no_audio: { ru: 'В контейнере нет завершённых аудиопакетов.', kk: 'Контейнерде аяқталған аудио пакеттер жоқ.' },
  opus_pre_skip: { ru: 'Начальный пропуск сэмплов больше доступного аудио.', kk: 'Өткізілетін бастапқы үлгілер қолдағы аудиодан көп.' },
  opus_duration_limit: { ru: 'Длительность полезного аудио вне допустимого диапазона.', kk: 'Пайдалы аудионың ұзақтығы рұқсат етілген аралықтан тыс.' },
} satisfies Record<string, Record<Locale, string>>

export type OggCode = keyof typeof oggReasons
type DiagnosticCode = ErrorCode | OggCode | 'download_size_mismatch' | 'download_partial' |
  'opus_frame_invalid' | 'opus_decode_shape' | 'decoder_permission' | 'decoder_unavailable' | 'cancelled'
export const telegramNoEosWarning = 'ogg_no_eos'
export type TelegramVoiceAudit = (stage: TelegramVoiceStage, code: DiagnosticCode | typeof telegramNoEosWarning | 'ok') => void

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
  ...oggReasons,
  download_size_mismatch: { ru: 'Размер аудиофайла не совпадает с данными Telegram.', kk: 'Аудиофайл өлшемі Telegram деректеріне сәйкес емес.' },
  download_partial: { ru: 'Telegram вернул только часть файла.', kk: 'Telegram файлдың бір бөлігін ғана жіберді.' },
  opus_frame_invalid: { ru: 'Libopus отклонил аудиопакет.', kk: 'Libopus аудио пакетті қабылдамады.' },
  opus_decode_shape: { ru: 'Декодер вернул неожиданный формат или число сэмплов.', kk: 'Декодер күтпеген пішім не үлгі санын қайтарды.' },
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
  readonly location?: { page: number; packet: number }
  constructor(stage: TelegramVoiceStage, code: DiagnosticCode, location?: TelegramVoiceFailure['location']) {
    super(stage + '/' + code)
    this.stage = stage
    this.code = code
    this.location = location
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
    if (error instanceof TelegramVoiceFailure) {
      if (error.stage === stage) audit?.(stage, error.code)
      throw error
    }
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
