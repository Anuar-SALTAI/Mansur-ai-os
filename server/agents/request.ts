import { agentRoles, type AgentControl, type AgentPreferences, type AgentRequest } from '../../shared/agents.ts'
import { locales, MAX_BUDGET_CENTS, MOCK_MODEL, type Locale } from '../../shared/protocol.ts'
import { archiveId } from '../../shared/backup.ts'
import { researchTargetLimit } from '../../shared/internet.ts'
import type { SourceFallback } from '../../shared/knowledge.ts'
import { CoreError } from '../errors.ts'

export const taskId = (value: unknown): value is string => typeof value === 'string' && archiveId.test(value)
const validUrls = (value: unknown): value is string[] => Array.isArray(value) && value.length>0 && value.length<=3 &&
  value.every((item)=>typeof item==='string' && Boolean(item.trim()) && item.length<=researchTargetLimit)

function readFallback(value: unknown): SourceFallback | undefined {
  if(value===undefined)return
  if(!value || typeof value!=='object' || Array.isArray(value))throw new CoreError('invalid_request')
  const row=value as Record<string,unknown>
  const {urls,identifier,revised,effective}=row
  const day=(input: unknown): input is string=>typeof input==='string' && /^\d{4}-\d{2}-\d{2}$/u.test(input) &&
    Number.isFinite(Date.parse(input)) && new Date(input).toISOString().slice(0,10)===input
  if(Object.keys(row).some((key)=>!['urls','identifier','revised','effective'].includes(key)) || !validUrls(urls) ||
    typeof identifier!=='string' || !/^[\p{L}\p{N}][\p{L}\p{N}./:–-]{2,45}$/u.test(identifier) || !/\p{N}/u.test(identifier) ||
    revised!==undefined && !day(revised) || effective!==undefined && !day(effective))throw new CoreError('invalid_request')
  return {urls,identifier,revised:typeof revised==='string'?revised:undefined,effective:typeof effective==='string'?effective:undefined}
}

export function readAgentRequest(data: Record<string, unknown>): AgentRequest {
  const { id, conversation, locale, goal, budgetCents, publicQuery, publicUrls, memory, cloud, models, roleBudgets, adaptive,browser } = data
  const target = typeof publicQuery === 'string' ? publicQuery.trim() : ''
  const legacyUrl = /^https?:\/\//iu.test(target)
  if (!taskId(id) || !taskId(conversation) || !locales.includes(locale as Locale) ||
    typeof goal !== 'string' || !goal.trim() || goal.length > 3000 || typeof budgetCents !== 'number' ||
    !Number.isInteger(budgetCents) || budgetCents < 0 || budgetCents > MAX_BUDGET_CENTS ||
    typeof memory !== 'boolean' || typeof cloud !== 'boolean' || (adaptive !== undefined && adaptive !== true) ||
    (publicQuery !== undefined && (!target || target.length > (legacyUrl ? researchTargetLimit : 140))) ||
    (publicUrls !== undefined && (publicQuery !== undefined || !validUrls(publicUrls))) || (browser!==undefined && browser!==true) ||
    (models !== undefined && (!models || typeof models !== 'object' || Array.isArray(models)))) throw new CoreError('invalid_request')
  if (roleBudgets !== undefined && (!roleBudgets || typeof roleBudgets !== 'object' || Array.isArray(roleBudgets))) throw new CoreError('invalid_request')
  const roleCaps = roleBudgets as Record<string, unknown> | undefined
  const caps = Object.fromEntries(agentRoles.map((role) => {
    const cap = roleCaps?.[role] ?? budgetCents
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 0 || cap > budgetCents) throw new CoreError('invalid_request')
    return [role, cap]
  })) as AgentRequest['roleBudgets']
  const choices = models as Record<string, unknown> | undefined
  const approved = legacyUrl ? [target] : publicUrls as string[] | undefined
  const fallback=readFallback(data.fallback)
  if((browser || fallback) && approved?.length!==1)throw new CoreError('invalid_request')
  const checked = Object.fromEntries(agentRoles.map((role) => {
    const model = choices?.[role] ?? MOCK_MODEL
    if (typeof model !== 'string' || model.length > 80) throw new CoreError('invalid_request')
    return [role, model]
  })) as AgentRequest['models']
  return { id, conversation, locale: locale as Locale, goal: goal.trim(), memory, cloud, models: checked, budgetCents, roleBudgets: caps, adaptive: adaptive === true ? true : undefined,
    publicQuery: target && !legacyUrl ? target : undefined, publicUrls:approved,browser:browser===true ? true : undefined,fallback }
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
