import type { Recurrence, ScheduleDraft } from '../../shared/autonomy.ts'
import { CoreError } from '../errors.ts'

export const minute = 60_000
export const day = 24 * 60 * minute
const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase().replace(/ё/gu, 'е')
const cadence = /^(?:каждый день|ежедневно|каждую неделю|еженедельно|по (?:воскресеньям|понедельникам|вторникам|средам|четвергам|пятницам|субботам)|каждые \d+ (?:минут(?:у|ы)?|час(?:а|ов)?)|однократно|один раз|завтра|күн сайын|күнде|апта сайын|әр (?:жексенбі|дүйсенбі|сейсенбі|сәрсенбі|бейсенбі|жұма|сенбі)|әр \d+ (?:минут|сағат) сайын|бір рет|ертең)(?=\s|[,.:]|$)/iu
const weekdays = [/воскресень|жексенбі/u, /понедельник|понедельникам|дүйсенбі/u, /вторник|сейсенбі/u, /сред|сәрсенбі/u, /четверг|бейсенбі/u, /пятниц|жұма/u, /суббот|сенбі/u]
const clockPattern = /\b([01]?\d|2[0-3]):([0-5]\d)(?:\s*-\s*(?:де|да|те|та))?/u
const explicitDate = /\b(\d{4}-\d{2}-\d{2})\b/u
const reject = /(?:^|\s)(?:не [\p{L}]+|агенттерсіз|жасама|тоқтат)(?=\s|[.,!]|$)/iu
const action = /(?:^|[^\p{L}])(?:изучай|исследуй|проверяй|проверь|проверить|отслеживай|мониторь|следи|собирай|готовь|подготовь|составляй|составь|анализируй|анализировать|ищи|найди|сообщай|напоминай|зертте\p{L}*|тексер\p{L}*|бақыла\p{L}*|қадағала\p{L}*|дайында\p{L}*|жина\p{L}*|талда\p{L}*|ізде\p{L}*|хабарла\p{L}*|ескерт\p{L}*|салыстыр\p{L}*)(?=[^\p{L}]|$)/iu

export function scheduleDraft(text: string, now = new Date()): ScheduleDraft | undefined {
  if (text.length > 3000 || /[«»“”"`]/u.test(text)) return
  const clean = text.trim().replace(/^(?:манс[ұу]р)[,!:\s]+/iu, '')
  const normalized = normalize(clean)
  const matched = cadence.exec(normalized)
  if (!matched) return
  const lead = matched[0]
  const interval = /\b(\d+)\s+(час\p{L}*|сағат|минут\p{L}*)/u.exec(lead)
  const timeParts = clockPattern.exec(clean)
  const date = explicitDate.exec(clean)?.[1]
  const weekday = weekdays.findIndex((pattern) => pattern.test(lead))
  const recurrence: Recurrence = interval ? 'interval' : weekday !== -1 || /недел|апта/u.test(lead) ? 'weekly' :
    /однократно|один раз|завтра|бір рет|ертең/u.test(lead) ? 'once' : 'daily'
  let goal = clean.slice(lead.length).replace(/^\s*(?:в|сағат)\s+/iu, '').replace(clockPattern, '')
    .replace(explicitDate, '').replace(/^[\s,.:—-]+/u, '').trim()
  if (goal.length < 8 || !action.test(goal) || reject.test(goal) || /[?]$/u.test(goal)) return
  if (recurrence === 'once' && /завтра|ертең/u.test(lead) && !date) {
    const tomorrow = new Date(now)
    tomorrow.setDate(tomorrow.getDate() + 1)
    return { goal, recurrence, date: localStamp(tomorrow.getTime()).slice(0, 10), time: timeParts && pad(timeParts[1]) + ':' + timeParts[2] || undefined }
  }
  const intervalMinutes = interval ? Number(interval[1]) * (/час|сағат/u.test(interval[2]) ? 60 : 1) : undefined
  goal = goal.replace(/^\s*(?:в|сағат)\s+/iu, '').trim()
  return { goal, recurrence, date, weekday: weekday < 0 ? undefined : weekday,
    intervalMinutes: intervalMinutes && intervalMinutes >= 5 && intervalMinutes <= 1440 ? intervalMinutes : undefined,
    time: timeParts && pad(timeParts[1]) + ':' + timeParts[2] || undefined }
}

const pad = (value: number | string) => String(value).padStart(2, '0')
export function localStamp(epoch: number) {
  const date = new Date(epoch)
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

export function wallTime(value: unknown) {
  if (typeof value !== 'string' || !/^20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value)) throw new CoreError('invalid_request')
  const epoch = new Date(value).getTime()
  if (!Number.isFinite(epoch) || localStamp(epoch) !== value) throw new CoreError('invalid_request')
  return epoch
}

export type Calendar = { recurrence: Recurrence; intervalMinutes: number; firstLocal: string; expiresAt: number }
export function advance(calendar: Calendar, due: number, through: number) {
  const { recurrence, intervalMinutes, firstLocal, expiresAt } = calendar
  if (recurrence === 'once') return { nextAt: null, occurrences: 1 }
  const last = Math.min(expiresAt, through)
  let nextAt = due
  let occurrences = 0
  if (recurrence === 'interval') {
    occurrences = Math.max(1, Math.floor((last - due) / (intervalMinutes * minute)) + 1)
    nextAt = due + occurrences * intervalMinutes * minute
  } else {
    const date = new Date(due)
    const [hours, minutes] = firstLocal.slice(11).split(':').map(Number)
    do {
      date.setDate(date.getDate() + (recurrence === 'daily' ? 1 : 7))
      date.setHours(hours, minutes, 0, 0)
      nextAt = date.getTime()
      occurrences++
    } while (nextAt <= last)
  }
  return { nextAt: nextAt <= expiresAt ? nextAt : null, occurrences }
}
