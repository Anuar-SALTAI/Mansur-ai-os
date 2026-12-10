import type { ResearchSource } from './internet.ts'
import type { DocumentInfo, ReadFailure,SourceFallback } from './knowledge.ts'
import type { ErrorCode, Locale, ModelOption } from './protocol.ts'

export const agentRoles = ['master', 'researcher', 'reviewer'] as const
export type AgentRole = typeof agentRoles[number]
export const agentVersions: Record<AgentRole, string> = { master: '0.6.1', researcher: '0.6.1', reviewer: '0.6.1' }
export type AgentState = 'active' | 'paused' | 'revoked' | 'expired'
export type TaskState = 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
export type AgentPhase = 'plan' | 'research' | 'review' | 'refine' | 'report'
export type AgentCard = { id: AgentRole; version: string; state: AgentState; until?: number }
export type AgentPlan = { summary: string; web: boolean; memory: boolean; needsOwner: boolean; newRole?: string }
export type AgentEvidence = { id: number; source: ResearchSource; text: string }
export type AgentClaim = { id: number; quote: string }
export type AgentReview = { accepted: AgentClaim[]; rejected: number; concerns: string; disputed: boolean; insufficient: boolean
  followup?: { reason: string; focus: import('./research-plan.ts').FollowupFocus; language: import('./internet.ts').SearchLanguage }
  arithmetic?: 'verified' | 'incorrect' | 'unsupported'
}
export type AgentFinding = { heading: string; detail: string; refs: number[] }
export type AgentReport = { summary: string; claims: AgentClaim[]; insufficient: boolean; needsOwner: boolean; recommendation?: string; newRole?: string; findings?: AgentFinding[]; steps?: string[]; risks?: string[] }
export type AgentCost = { spent: number; held: number }
export type AgentAssignment = { id: string; role: AgentRole; phase: AgentPhase; version: string; model: string; state: TaskState;
  error?: ErrorCode; cost: AgentCost }
export type ProviderCompletion = {
  state: 'completed' | 'incomplete' | 'failed' | 'refused' | 'cancelled'
  reason?: 'max_output_tokens' | 'max_messages' | 'content_filter' | 'other'
}
export type AgentModelDiagnostics = {
  completion: ProviderCompletion['state'] | 'not_dispatched' | 'unknown'
  reason?: ProviderCompletion['reason']
  error?: ErrorCode
  requestId?: string
  maxOutputTokens: number
  countedInputTokens?: number
  inputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
}
export type AgentOperation = { id: string; assignment: string; kind: string; state: 'started' | 'done' | 'blocked' | 'failed' | 'cancelled' | 'interrupted'; cost: AgentCost; diagnostics?: AgentModelDiagnostics }
export type AgentTask = { id: string; conversation: string; goal: string; state: TaskState; createdAt: number; error?: ErrorCode;
  budgetCents: number; plan?: AgentPlan; review?: AgentReview; report?: AgentReport; cost: AgentCost;
  assignments: AgentAssignment[]; operations: AgentOperation[]; evidence: AgentEvidence[];
  memories: { title: string; text: string }[];
  research?: { outcome: 'pending' | 'insufficient' | 'supported'; documents: DocumentInfo[]; failures: ReadFailure[] } }
export type AgentView = { halted: boolean; roles: AgentCard[]; models: ModelOption[]; active?: string; ownerCost: AgentCost;
  tasks: Pick<AgentTask, 'id' | 'goal' | 'state' | 'createdAt'>[] }
export type AgentRequest = { id: string; conversation: string; goal: string; locale: Locale; publicQuery?: string;
  publicUrls?: string[]; browser?: true; fallback?: SourceFallback; memory: boolean; cloud: boolean; models: Record<AgentRole, string>; budgetCents: number; adaptive?: true; roleBudgets?: Partial<Record<AgentRole, number>> }
export type AgentControl = { action: 'stop' | 'resume' } | { action: 'cancel'; id: string }
  | { action: 'activate' | 'pause' | 'revoke'; role: AgentRole; hours?: number }

export type AgentPreferences = {
  mode: 'manual' | 'suggest' | 'auto'
  strategy: 'manual' | 'adaptive'
  models: Record<AgentRole, string>
  allowTerra: boolean
  autoCloud: boolean
  autoWeb: boolean
  budgetCents: number
}
export const defaultAgentPreferences: AgentPreferences = {
  mode: 'suggest', strategy: 'manual', models: { master: 'mock', researcher: 'mock', reviewer: 'mock' },
  allowTerra: false, autoCloud: false, autoWeb: false, budgetCents: 0,
}
export type AgentTurnProgress = { phase?: AgentPhase; role?: AgentRole; cost: AgentCost; error?: ErrorCode }
export type StructuredIssue = {
  path: string
  reason: 'empty' | 'json' | 'type' | 'required' | 'extra' | 'length' | 'count' | 'value' | 'identifier' | 'duplicate' | 'rejected' | 'incomplete' | 'usage'
  expected?: { type: string; min?: number; max?: number }
  received?: { type: string; size?: number }
}
