import { memoryQuestion, parseMemoryCommand } from './persistent-memory.ts'
import { researchFacets, researchIntent, researchTokens, researchYears } from './research-plan.ts'

export type CoordinationIntent = 'chat' | 'memory' | 'research' | 'analysis' | 'agents'

const groups = [
  /^(?:сравн|сопостав|различ|динамик|салыстыр|айырмаш|серпін|compar|trend)/u,
  /^(?:провер|верифиц|источник|достовер|официаль|тексер|дәйек|дереккөз|ресми|verify|sources?|official)/u,
  /^(?:рис[кки]|огранич|противореч|требован|документ|тәуекел|шекте|қайшылық|талап|құжат|risk|eligibility|requirement)/u,
  /^(?:разработ|подготов|подготовк|состав|вывод|рекоменд|стратег|план|әзірле|қорытынды|жоспар|ұсыны|дайында|recommend|prepare|roadmap|plan)/u,
  /^(?:анал[ии]|проанализ|исследова|оцени|талда|талдау|бағала|зертте|analy[sz]|research|evaluat)/u,
]
const quoted = /«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`/gu
const noCoordination = /(?:без (?:агентов|интернета)|не (?:привлекай|запускай|используй|ищи)|агенттерсіз|интернетсіз|агенттерді (?:қоспа|іске қоспа)|интернетті қолданба|интернеттен іздеме)/iu

export function coordinationIntent(text: string): CoordinationIntent {
  if (memoryQuestion(text) || parseMemoryCommand(text)) return 'memory'
  const visible = text.replace(quoted, ' ')
  if (noCoordination.test(visible)) return 'chat'
  const words = researchTokens(visible)
  const dimensions = groups.map((pattern) => words.some((word) => pattern.test(word)))
  const distinct = dimensions.filter(Boolean).length
  const clauses = visible.split(/[;.!?\n]|,|\s(?:и|затем|после этого|және|содан кейін|әрі)\s/iu)
    .filter((part) => researchTokens(part).length >= 3).length
  const topics = researchFacets(words).length
  const conversational = words.some((word) => /^(?:сәлем|привет|здравств|көңіл|настроен|спасибо|рақмет|әзіл)/u.test(word))
  if (!distinct && !topics && conversational) return 'chat'
  const comparesPeriods = dimensions[0] && researchYears(words, new Date().getFullYear()).length > 1
  const research = researchIntent(visible)
  const structure = Math.min(3, clauses) + Number(comparesPeriods) + Number(topics >= 3)
  const multiDeliverable = words.length >= 14 && structure >= 3 && dimensions[2] && dimensions[3]
  if (multiDeliverable || (words.length >= 8 && distinct >= 3 && distinct + structure >= 5)) return 'agents'
  if (words.length >= 8 && distinct >= 2 && (dimensions[4] || dimensions[3]) && structure >= 2) return 'analysis'
  if (research) return 'research'
  return 'chat'
}
