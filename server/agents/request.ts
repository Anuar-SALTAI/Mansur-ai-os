import { agentRoles, type AgentControl, type AgentPreferences, type AgentRequest } from '../../shared/agents.ts'
import { locales, MAX_BUDGET_CENTS, MOCK_MODEL, type Locale } from '../../shared/protocol.ts'
import { archiveId } from '../../shared/backup.ts'
import { researchTargetLimit } from '../../shared/internet.ts'
import { CoreError } from '../errors.ts'

export const taskId = (value: unknown): value is string => typeof value === 'string' && archiveId.test(value)

export function readAgentRequest(data: Record<string, unknown>): AgentRequest {
  const { id, conversation, locale, goal, budgetCents, publicQuery, publicUrls, memory, cloud, models, roleBudgets, adaptive } = data
  const target = typeof publicQuery === 'string' ? publicQuery.trim() : ''
  const legacyUrl = /^https?:\/\//iu.test(target)
  if (!taskId(id) || !taskId(conversation) || !locales.includes(locale as Locale) ||
    typeof goal !== 'string' || !goal.trim() || goal.length > 3000 || typeof budgetCents !== 'number' ||
    !Number.isInteger(budgetCents) || budgetCents < 0 || budgetCents > MAX_BUDGET_CENTS ||
    typeof memory !== 'boolean' || typeof cloud !== 'boolean' || (adaptive !== undefined && adaptive !== true) ||
    (publicQuery !== undefined && (!target || target.length > (legacyUrl ? researchTargetLimit : 140))) ||
    (publicUrls !== undefined && (publicQuery !== undefined || !Array.isArray(publicUrls) || !publicUrls.length || publicUrls.length > 3 ||
      publicUrls.some((item)=>typeof item !== 'string' || !item.trim() || item.length > researchTargetLimit))) ||
    (models !== undefined && (!models || typeof models !== 'object' || Array.isArray(models)))) throw new CoreError('invalid_request')
  if (roleBudgets !== undefined && (!roleBudgets || typeof roleBudgets !== 'object' || Array.isArray(roleBudgets))) throw new CoreError('invalid_request')
  const roleCaps = roleBudgets as Record<string, unknown> | undefined
  const caps = Object.fromEntries(agentRoles.map((role) => {
    const cap = roleCaps?.[role] ?? budgetCents
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 0 || cap > budgetCents) throw new CoreError('invalid_request')
    return [role, cap]
  })) as AgentRequest['roleBudgets']
  const choices = models as Record<string, unknown> | undefined
  const checked = Object.fromEntries(agentRoles.map((role) => {
    const model = choices?.[role] ?? MOCK_MODEL
    if (typeof model !== 'string' || model.length > 80) throw new CoreError('invalid_request')
    return [role, model]
  })) as AgentRequest['models']
  return { id, conversation, locale: locale as Locale, goal: goal.trim(), memory, cloud, models: checked, budgetCents, roleBudgets: caps, adaptive: adaptive === true ? true : undefined,
    publicQuery: target && !legacyUrl ? target : undefined, publicUrls: legacyUrl ? [target] : publicUrls as string[] | undefined }
}

export function readAgentControl(data: Record<string, unknown>): AgentControl {
  if ((data.action === 'stop' || data.action === 'resume') && data.confirmed === true) return { action: data.action }
  if (data.action === 'cancel' && taskId(data.id)) return { action: 'cancel', id: data.id }
  const role = agentRoles.find((item) => item === data.role)
  const { action, hours } = data
  if (role && (action === 'activate' || action === 'pause' || action === 'revoke') && data.confirmed === true &&
    (hours === undefined || action === 'activate' && typeof hours === 'number' && Number.isInteger(hours) && hours >= 1 && hours <= 168)) {
    return { action, role, hours: typeof hours === 'number' ? hours : undefined }
  }
  throw new CoreError('invalid_request')
}

export function readAgentPreferences(data: Record<string, unknown>): AgentPreferences {
  const { mode, strategy, allowTerra, autoCloud, autoWeb, budgetCents, models } = data
  if ((mode !== 'manual' && mode !== 'suggest' && mode !== 'auto') ||
    (strategy !== 'manual' && strategy !== 'adaptive') ||
    typeof allowTerra !== 'boolean' || typeof autoCloud !== 'boolean' || typeof autoWeb !== 'boolean' ||
    typeof budgetCents !== 'number' || !Number.isInteger(budgetCents) || budgetCents < 0 || budgetCents > MAX_BUDGET_CENTS ||
    !models || typeof models !== 'object' || Array.isArray(models) ||
    ((mode === 'auto' || allowTerra || autoCloud || autoWeb) && data.confirmed !== true)) throw new CoreError('invalid_request')
  const choices = models as Record<string, unknown>
  const chosen = Object.fromEntries(agentRoles.map((role) => {
    if (typeof choices[role] !== 'string') throw new CoreError('invalid_request')
    return [role, choices[role]]
  })) as AgentPreferences['models']
  return { mode, strategy, allowTerra, autoCloud: mode === 'auto' && autoCloud,
    autoWeb: mode === 'auto' && autoWeb, budgetCents, models: chosen }
}
