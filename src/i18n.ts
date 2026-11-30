import type { ErrorCode, Locale, TurnStatus } from '../shared/protocol'

export const copy = {
  ru: {
    app: 'MANSUR AI OS', user: 'Вы', assistant: 'Мансур', language: 'Язык интерфейса',
    offline: 'Ожидает входа', boot: 'Запуск', dormant: 'Готов', thinking: 'Обработка запроса', speaking: 'Ответ поступает',
    loginTitle: 'Локальная сессия', loginHint: 'Введите пароль, заданный при запуске сервера.',
    password: 'Пароль', login: 'Войти', authenticating: 'Вход…',
    graphics: 'Облегчённая графика', history: 'История', newChat: 'Новый диалог', emptyHistory: 'Диалогов пока нет',
    untitled: 'Без названия', deleteChat: 'Удалить диалог', cancelDelete: 'Отмена', confirmDelete: 'Удалить',
    deletePrompt: 'Удалить выбранный диалог и его историю?', more: 'Показать более ранние',
    dialog: 'Диалог', emptyDialog: 'Напишите сообщение, чтобы начать диалог.',
    message: 'Сообщение', send: 'Отправить', stop: 'Остановить', stopping: 'Остановка…',
    provider: 'Модель', local: 'MockProvider · локальный режим', unchecked: 'OpenAI · ожидает первого запроса',
    available: 'OpenAI · доступен', error: 'OpenAI · ошибка последнего запроса',
  },
  kk: {
    app: 'MANSUR AI OS', user: 'Сіз', assistant: 'Мансұр', language: 'Интерфейс тілі',
    offline: 'Кіруді күтуде', boot: 'Іске қосылуда', dormant: 'Дайын', thinking: 'Сұрау өңделуде', speaking: 'Жауап келіп жатыр',
    loginTitle: 'Жергілікті сеанс', loginHint: 'Серверді іске қосқанда орнатылған құпиясөзді енгізіңіз.',
    password: 'Құпиясөз', login: 'Кіру', authenticating: 'Кіруде…',
    graphics: 'Жеңілдетілген графика', history: 'Тарих', newChat: 'Жаңа диалог', emptyHistory: 'Диалогтар әлі жоқ',
    untitled: 'Атауы жоқ', deleteChat: 'Диалогты жою', cancelDelete: 'Бас тарту', confirmDelete: 'Жою',
    deletePrompt: 'Таңдалған диалог пен оның тарихын жою керек пе?', more: 'Алдыңғыларын көрсету',
    dialog: 'Диалог', emptyDialog: 'Диалог бастау үшін хабарлама жазыңыз.',
    message: 'Хабарлама', send: 'Жіберу', stop: 'Тоқтату', stopping: 'Тоқтатылуда…',
    provider: 'Модель', local: 'MockProvider · жергілікті режим', unchecked: 'OpenAI · алғашқы сұрауды күтуде',
    available: 'OpenAI · қолжетімді', error: 'OpenAI · соңғы сұрауда қате болды',
  },
} satisfies Record<Locale, Record<string, string>>

export const statusText = {
  ru: { running: 'Выполняется', completed: 'Готово', cancelled: 'Остановлено', failed: 'Ошибка', interrupted: 'Прервано перезапуском' },
  kk: { running: 'Орындалуда', completed: 'Дайын', cancelled: 'Тоқтатылды', failed: 'Қате', interrupted: 'Қайта іске қосылғанда үзілді' },
} satisfies Record<Locale, Record<TurnStatus, string>>

export const errors = {
  ru: {
    unauthorized: 'Неверный пароль или сессия истекла. Войдите снова.',
    forbidden: 'Запрос отклонён политикой доступа.',
    login_limited: 'Слишком много попыток. Попробуйте снова через минуту.',
    invalid_request: 'Проверьте формат и длину сообщения.',
    body_limit: 'Слишком большой запрос.',
    not_found: 'Диалог или запрос больше недоступен.',
    busy: 'Другой запрос ещё выполняется.',
    conflict: 'Этот запрос уже был принят.',
    provider_auth: 'OpenAI отклонил авторизацию или доступ к модели.',
    provider_rate_limit: 'Достигнут лимит OpenAI. Повторите позже.',
    provider_unavailable: 'Провайдер недоступен. Повторите позже.',
    provider_incomplete: 'Провайдер завершил ответ досрочно.',
    timeout: 'Истекло время ожидания ответа.',
    response_limit: 'Достигнут предел длины ответа.',
    server_error: 'Локальный сервер не смог обработать запрос.',
    connection_lost: 'Связь с локальным сервером потеряна.',
  },
  kk: {
    unauthorized: 'Құпиясөз қате немесе сеанс аяқталды. Қайта кіріңіз.',
    forbidden: 'Қатынас саясаты сұрауды қабылдамады.',
    login_limited: 'Әрекет тым көп. Бір минуттан соң қайталаңыз.',
    invalid_request: 'Хабарламаның пішімі мен ұзындығын тексеріңіз.',
    body_limit: 'Сұрау тым үлкен.',
    not_found: 'Диалог немесе сұрау қолжетімсіз.',
    busy: 'Басқа сұрау әлі орындалып жатыр.',
    conflict: 'Бұл сұрау бұрын қабылданған.',
    provider_auth: 'OpenAI кіруді немесе модельге рұқсатты қабылдамады.',
    provider_rate_limit: 'OpenAI шегіне жетті. Кейінірек қайталаңыз.',
    provider_unavailable: 'Провайдер қолжетімсіз. Кейінірек қайталаңыз.',
    provider_incomplete: 'Провайдер жауапты ерте аяқтады.',
    timeout: 'Жауап күту уақыты аяқталды.',
    response_limit: 'Жауап ұзындығының шегіне жетті.',
    server_error: 'Жергілікті сервер сұрауды өңдей алмады.',
    connection_lost: 'Жергілікті сервермен байланыс үзілді.',
  },
} satisfies Record<Locale, Record<ErrorCode, string>>
