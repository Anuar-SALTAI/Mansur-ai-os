import type { AgentCost } from './agents.ts'
import type { FactoryCard } from './factory.ts'
import type { Locale } from './protocol.ts'

export type ObservationOrigin = 'coordination' | 'factory' | 'academy' | 'autonomy'
export type Issue = 'rights_blocked' | 'budget_blocked' | 'provider_failure' | 'interrupted' | 'task_failed' |
  'unsupported_result' | 'incorrect_calculation' | 'criterion_failed' | 'security_violation'
export type Severity = 'information' | 'warning' | 'critical'
export type OfficeState = 'waiting' | 'working' | 'researching' | 'training' | 'checking' |
  'meeting' | 'completed' | 'error' | 'stopped'
export type Observation = {
  id: string; origin: ObservationOrigin; subject: string; version?: string; task?: string; phase: string; at: number; state: OfficeState
}
export type Incident = {
  id: string; origin: ObservationOrigin; subject: string; version?: string; task: string; at: number;
  issue: Issue; severity: Severity; resolvedAt?: number
}
export type ProposalKind = 'instructions' | 'curriculum' | 'workflow' | 'retrain'
export type ProposalState = 'proposed' | 'verified' | 'approved' | 'applied' | 'rejected' | 'rolled_back'
export type ReviewEvidence = { checks: number; technical: number; accepted: number; rejected: number; insufficient: number }
export type Totals = { completed: number; failed: number; stopped: number; running: number; blocked: number }
export type Quality = { checked: number; passed: number }
export type Proposal = {
  id: string; subject: string; version: string; kind: ProposalKind; issue: Issue; evidence: string[];
  state: ProposalState; at: number; verifiedAt?: number; appliedAt?: number; appliedVersion?: string;
  before?: string; after?: string;
  comparison?: { status: 'insufficient' | 'observed'; model?: string; activity?: string; before?: Quality; after?: Quality }
}
export type Decision = { proposal: string; action: 'verify' | 'approve' | 'apply' | 'reject' | 'rollback' | 'resolve'; at: number }
export type ModelMetrics = AgentCost & Totals & {
  model: string; metered: number; withTokens: number; inputTokens?: number; outputTokens?: number; quality?: Quality
}
export type AgentMetrics = FactoryCard & {
  office: OfficeState; totals: Totals; review: ReviewEvidence; quality?: Quality; blockedAttempts: number;
  errors: Partial<Record<Issue, number>>; models: ModelMetrics[]; restricted: boolean
}
export type ReportCadence = 'daily' | 'weekly'
export type ReportPreferences = {
  daily: boolean; weekly: boolean; hour: number; weekday: number; locale: Locale; telegram: boolean
}
export type Report = {
  id: string; cadence: ReportCadence; from: number; to: number; at: number; zone: string;
  summary: Totals & AgentCost & { reviewed: number; incidents: number; critical: number; proposals: number; blockedAttempts: number }
}
export type AccountabilityView = {
  from: number; to: number; agents: AgentMetrics[]; incidents: Incident[]; proposals: Proposal[]; decisions: Decision[];
  office: Observation[]; reports: Report[]; schedule: ReportPreferences & { zone: string }; halted: boolean
}
