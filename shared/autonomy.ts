import type { AgentCost, AgentPhase, AgentRole, AgentTask } from './agents.ts'
import type { InternetMode, InternetProvider } from './internet.ts'
import type { ErrorCode, Locale, ModelOption } from './protocol.ts'

export type Recurrence = 'once' | 'daily' | 'weekly' | 'interval'
export type ScheduleDraft = { goal: string; recurrence: Recurrence; time?: string; weekday?: number; intervalMinutes?: number; date?: string }
export type ScheduleConfig = {
  conversation: string; locale: Locale; goal: string; firstLocal: string; expiresLocal: string
  recurrence: Recurrence; intervalMinutes: number; priority: 0 | 1 | 2
  models: Record<AgentRole, string>; cloud: boolean; publicQuery?: string; sources: string[]; condition: string
  budgetCents: number; totalCents: number
}
export type Schedule = ScheduleConfig & {
  id: string; revision: number; state: 'active' | 'paused' | 'finished'; nextAt: number | null
  expiresAt: number; zone: string; cost: AgentCost; problem?: ErrorCode
}
export type RunState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'missed' | 'blocked'
export type ScheduleRun = {
  id: string; schedule: string; goal: string; scheduledAt: number; endedAt?: number
  state: RunState; problem?: ErrorCode; phase?: AgentPhase; role?: AgentRole
  cost: AgentCost; task?: string; missed: number
}
export type ScheduleNotice = {
  id: number; run: string; goal: string; at: number; read: boolean; kind: 'report' | 'change' | 'condition' | 'unavailable' | 'missed' | 'failed'
  sources: string[]
}
export type AutonomyView = {
  schedules: Schedule[]; runs: ScheduleRun[]; notices: ScheduleNotice[]; unread: number
  halted: boolean; zone: string; models: ModelOption[]; now: number
  internet: { mode: InternetMode; provider: InternetProvider }
}
export type ScheduleDetails = { run: ScheduleRun; task?: AgentTask }
