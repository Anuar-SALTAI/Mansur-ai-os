import type { MemoryDraft } from '../shared/persistent-memory.ts'
import type { Locale } from '../shared/protocol.ts'

export function normalizeMemoryText(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

const colors = [
  { id: 'blue', ru: 'синий', kk: 'көк', forms: /^(?:син(?:ий|яя|ее|ие|его|ему|им|юю)|көк)$/u },
  { id: 'green', ru: 'зелёный', kk: 'жасыл', forms: /^(?:зелен(?:ый|ая|ое|ые|ого|ому|ым|ую)|жасыл)$/u },
  { id: 'red', ru: 'красный', kk: 'қызыл', forms: /^(?:красн(?:ый|ая|ое|ые|ого|ому|ым|ую)|қызыл)$/u },
  { id: 'white', ru: 'белый', kk: 'ақ', forms: /^(?:бел(?:ый|ая|ое|ые|ого|ому|ым|ую)|ақ)$/u },
  { id: 'black', ru: 'чёрный', kk: 'қара', forms: /^(?:черн(?:ый|ая|ое|ые|ого|ому|ым|ую)|қара)$/u },
  { id: 'yellow', ru: 'жёлтый', kk: 'сары', forms: /^(?:желт(?:ый|ая|ое|ые|ого|ому|ым|ую)|сары)$/u },
  { id: 'sky', ru: 'голубой', kk: 'көгілдір', forms: /^(?:голуб(?:ой|ая|ое|ые|ого|ому|ым|ую)|көгілдір)$/u },
  { id: 'turquoise', ru: 'бирюзовый', kk: 'көгілдір жасыл', forms: /^(?:бирюзов(?:ый|ая|ое|ые|ого|ому|ым|ую))$/u },
  { id: 'purple', ru: 'фиолетовый', kk: 'күлгін', forms: /^(?:фиолетов(?:ый|ая|ое|ые|ого|ому|ым|ую)|күлгін)$/u },
] as const

export function memoryColor(text: string) {
  const words = normalizeMemoryText(text).split(' ')
  const matches = words.flatMap((word, index) => {
    const color = colors.find(({ forms }) => forms.test(word))
    return color ? [{ color, word, index }] : []
  })
  if (!matches.length) return undefined
  if (matches.every(({ color }) => color.id === matches[0].color.id)) return matches.at(-1)
  // Use a new value only when the speaker marks a correction explicitly.
  const pivot = words.findLastIndex((word) => ['теперь', 'сейчас', 'стал', 'стала', 'енді', 'қазір', 'болды', 'на'].includes(word) ||
    (word === 'а' && words.includes('не')))
  if (pivot < 0) return undefined
  const replacement = matches.filter(({ index }) => index > pivot)
  return replacement.length === 1 ? replacement[0] : undefined
}

export function recalledColor(text: string, locale?: Locale) {
  const known = memoryColor(text)
  if (known && locale) return known.color[locale]
  // Legacy records sometimes stored the full label and punctuation as the value.
  return text.trim().replace(/^(?:(?:(?:мой|ваш) )?(?:любимый|предпочтительный) цвет|(?:(?:менің|сіздің) )?(?:сүйікті|ұнататын) түс(?:ім|іңіз))\s*(?:[—–:-]\s*|\s+)/iu, '')
    .replace(/[.!…]+$/u, '')
}

const topics = [
  { id: 'fishing', ru: 'рыбалка', kk: 'балық аулау', words: /рыбалк|рыболов|удочк|лов(?:ить|лю) рыб|балық аула/iu },
  { id: 'reading', ru: 'чтение', kk: 'кітап оқу', words: /чтени|чита(?:ть|ю|л)|книг|кітап оқ/iu },
  { id: 'music', ru: 'музыка', kk: 'музыка', words: /музык|игра(?:ть|ю) на|домбр|домбыра|ән айт/iu },
  { id: 'running', ru: 'бег', kk: 'жүгіру', words: /(?:^|\s)бег(?:ать|ом|аю)?(?:$|\s)|жүгір/iu },
  { id: 'travel', ru: 'путешествия', kk: 'саяхат', words: /путешеств|саяхат|туризм/iu },
  { id: 'photography', ru: 'фотография', kk: 'фотосурет', words: /фотограф|фотосурет|суретке түсі/iu },
  { id: 'cooking', ru: 'кулинария', kk: 'ас әзірлеу', words: /кулинар|готов(?:ить|лю) еду|ас әзірле|тамақ пісір/iu },
] as const

export function memoryTopic(text: string) {
  return topics.find(({ words }) => words.test(normalizeMemoryText(text)))
}

export function interestConcept(value: string) {
  const topic = memoryTopic(value)
  return topic ? `interest:${topic.id}` : `interest:${normalizeMemoryText(value).slice(0, 80)}`
}

export function isInterest(entry: Pick<MemoryDraft, 'title' | 'text' | 'category'> & { concept?: string }) {
  if (entry.category !== 'preferences') return false
  if (entry.concept) return entry.concept.startsWith('interest:')
  const title = normalizeMemoryText(entry.title)
  return /^(?:интерес|хобби|увлечен|қызығушылық|әуестік)/u.test(title) ||
    (!/(?:цвет|түс|сусын|напиток|язык|тілі|привычка|әдет)/u.test(title) && Boolean(memoryTopic(entry.text)))
}

export function interestLabel(value: string, locale: Locale) {
  return memoryTopic(value)?.[locale] ?? value.trim().replace(/[.!…]+$/u, '')
}

export function interestRelevance(entry: Pick<MemoryDraft, 'text' | 'title'> & { concept?: string }, query: string) {
  const topic = memoryTopic(query)
  if (topic && (entry.concept === `interest:${topic.id}` || memoryTopic(entry.text)?.id === topic.id)) return 3
  if (entry.concept?.startsWith('interest:')) return 2
  return 1
}
