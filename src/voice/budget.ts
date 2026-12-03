import type { BudgetLimit, Locale } from '../../shared/protocol'
import { errors } from '../i18n'

export function budgetMessage(locale: Locale, limit?: BudgetLimit) {
  if (!limit) return errors[locale].budget_limit
  const { stage, scope, requiredNanos, availableNanos } = limit
  const currency = new Intl.NumberFormat(locale === 'kk' ? 'kk-KZ' : 'ru-RU', {
    style: 'currency', currency: 'USD', maximumFractionDigits: 9,
  })
  const required = currency.format(requiredNanos / 1e9)
  const available = currency.format(availableNanos / 1e9)
  const operation = (locale === 'kk'
    ? { stt: 'Сөзді тану', text: 'Жауап құрастыру', tts: 'Дыбыстау', search: 'Интернеттен іздеу' }
    : { stt: 'Распознавание', text: 'Генерация', tts: 'Озвучивание', search: 'Поиск в интернете' })[stage]
  const period = (locale === 'kk'
    ? { request: 'сұрау шегі', day: 'күндік шек', month: 'айлық шек' }
    : { request: 'лимит на запрос', day: 'дневной лимит', month: 'месячный лимит' })[scope]
  return locale === 'kk'
    ? `${operation} орындалмады (${period}). Резервке ${required} қажет, қолжетімді сома ${available}.`
    : `${operation}. Превышен ${period}. Для резерва требуется ${required}, доступно ${available}.`
}
