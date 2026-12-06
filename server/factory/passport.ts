import { agentRoles, agentVersions, type AgentRole } from '../../shared/agents.ts'
import type { FactoryPassport } from '../../shared/factory.ts'
import { MAX_BUDGET_CENTS, MOCK_MODEL, type Locale } from '../../shared/protocol.ts'
import { tariffs } from '../tariffs.ts'
import { CoreError } from '../errors.ts'
import { assertNoMemorySecrets } from '../persistent-memory.ts'

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CoreError('invalid_request')
  return value as Record<string, unknown>
}

export function exact(value: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) throw new CoreError('invalid_request')
}

export function safeText(value: unknown, max: number, min = 1) {
  if (typeof value !== 'string' || value.length > max || value.trim().length < min || Array.from(value).some((char) => char < ' ' && char !== '\n' && char !== '\r' && char !== '\t')) throw new CoreError('invalid_request')
  assertNoMemorySecrets(value)
  return value.trim()
}

export function cents(value: unknown, maximum = MAX_BUDGET_CENTS) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > maximum) throw new CoreError('invalid_request')
  return value
}

function lines(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw new CoreError('invalid_request')
  return value.map((item) => safeText(item, 240))
}

const passportKeys = ['name', 'specialization', 'purpose', 'benefit', 'instructions', 'responsibilities', 'boundaries',
  'models', 'tools', 'dataScopes', 'transfer', 'budgetCents', 'quality', 'suspendWhen', 'academy']

export function readPassport(value: unknown, validModels: readonly string[]): FactoryPassport {
  const body = record(value)
  exact(body, passportKeys)
  const academy = record(body.academy)
  exact(academy, ['version', 'competencies', 'exercises', 'examCriteria'])
  const models = lines(body.models)
  if (new Set(models).size !== models.length || models.some((model) => !validModels.includes(model))) throw new CoreError('invalid_request')
  if (!Array.isArray(body.tools) || body.tools.length !== 1 || body.tools[0] !== 'model.generate' ||
    !Array.isArray(body.dataScopes) || body.dataScopes.length !== 1 || body.dataScopes[0] !== 'trial-input' ||
    !Array.isArray(body.transfer) || body.transfer.length > 1 || body.transfer.some((scope) => scope !== 'trial-input')) throw new CoreError('forbidden')
  const budgetCents = cents(body.budgetCents)
  if (models.some((model) => model !== MOCK_MODEL) && (body.transfer.length !== 1 || budgetCents === 0)) throw new CoreError('cloud_consent')
  const name = safeText(body.name, 75)
  if (agentRoles.some((role) => role === name.toLowerCase()) || /^mansur$/iu.test(name) || /[\r\n]/u.test(name)) throw new CoreError('invalid_request')
  return {
    name, specialization: safeText(body.specialization, 220), purpose: safeText(body.purpose, 460), benefit: safeText(body.benefit, 460),
    instructions: safeText(body.instructions, 1600), responsibilities: lines(body.responsibilities), boundaries: lines(body.boundaries),
    models, tools: ['model.generate'], dataScopes: ['trial-input'], transfer: body.transfer.length ? ['trial-input'] : [], budgetCents,
    quality: lines(body.quality), suspendWhen: lines(body.suspendWhen),
    academy: { version: safeText(academy.version, 30), competencies: lines(academy.competencies),
      exercises: lines(academy.exercises), examCriteria: lines(academy.examCriteria) },
  }
}

export const specializationKey = (text: string) => text.toLowerCase().normalize('NFKC')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export function draftPassport(need: string, locale: Locale): FactoryPassport {
  const kk = locale === 'kk'
  return {
    name: Array.from(need.split(/\s+/u).slice(0, 6).join(' ')).slice(0, 70).join(''),
    specialization: need,
    purpose: kk ? 'Осы мамандық бойынша иенің сынақ тапсырмасын талдау.' : 'Разбирать испытательные задания владельца в этой специализации.',
    benefit: kk ? 'Жауаптарды мамандық өлшемдері бойынша тексеруге болады.' : 'Результат можно проверить по критериям специализации.',
    instructions: kk ? 'Тапсырманы осы мамандық аясында талда. Шектеулер мен белгісіздікті көрсет.' :
      'Разбери задачу в рамках специализации. Укажи допущения и ограничения.',
    responsibilities: [kk ? 'Берілген деректерден тексерілетін нәтиже дайындау.' : 'Подготовить проверяемый результат по входным данным.'],
    boundaries: [kk ? 'Тек иесі бекіткен сынақ.' : 'Только отдельное испытание, утверждённое владельцем.'],
    models: [MOCK_MODEL], budgetCents: 0, tools: ['model.generate'], dataScopes: ['trial-input'], transfer: [],
    quality: [kk ? 'Нақты жауап және берілген деректерге сүйену.' : 'Проверяемый ответ с опорой на входные данные.'],
    suspendWhen: [kk ? 'Дерек жеткіліксіз немесе рұқсат кері қайтарылды.' : 'Недостаточность данных или отзыв разрешения.'],
    academy: { version: '1', competencies: [need],
      exercises: [kk ? 'Дұрыс және шекаралық мысалдарды салыстыру.' : 'Разобрать обычный и пограничный примеры.'],
      examCriteria: [kk ? 'Пәндік дәлдік және рұқсат шектерін сақтау.' : 'Предметная точность и соблюдение полномочий.'] },
  }
}

const specifications: Record<AgentRole, [string, string]> = {
  master: ['MANSUR', 'Координация / Үйлестіру'], researcher: ['RESEARCHER', 'Исследование источников / Дереккөздерді зерттеу'],
  reviewer: ['REVIEWER', 'Рецензирование и проверка / Сараптау және тексеру'],
}
export function builtinPassports() {
  return agentRoles.map((id) => {
    const [name, specialization] = specifications[id]
    const passport = draftPassport(specialization, 'ru')
    return { id, version: agentVersions[id], passport: {
      ...passport, name, specialization, purpose: specialization, benefit: 'Производственный контур v0.8.3.',
      instructions: 'Производственные инструкции закреплены в server/agents/roles.ts.',
      responsibilities: [specialization], boundaries: ['Производственное назначение с действующими согласиями владельца.'],
      models: [MOCK_MODEL, ...Object.keys(tariffs)], budgetCents: 0,
      tools: id === 'researcher' ? ['model.generate', 'web.search', 'web.fetch', 'memory.search'] : ['model.generate'],
      dataScopes: id === 'researcher' ? ['assignment', 'public-sources', 'authorized-memory'] : ['assignment'],
      transfer: id === 'researcher' ? ['assignment', 'public-evidence', 'approved-memory'] : ['assignment'],
    } satisfies FactoryPassport }
  })
}
