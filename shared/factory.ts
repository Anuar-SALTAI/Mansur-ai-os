import type { AgentCost, AgentRole, TaskState } from './agents.ts'
import type { ErrorCode, Locale, ModelOption } from './protocol.ts'

export type FactoryState = 'preparation' | 'evaluation' | 'admitted' | 'paused' | 'isolated' | 'retired'
export type FactoryTool = 'model.generate' | 'web.search' | 'web.fetch' | 'memory.search'
export type FactoryScope = 'trial-input' | 'assignment' | 'public-sources' | 'authorized-memory'
export type FactoryTransfer = 'trial-input' | 'assignment' | 'public-evidence' | 'approved-memory'
export type AcademyPlan = { version: string; competencies: string[]; exercises: string[]; examCriteria: string[] }
export type AcademyMaterial = { id: string; version: string; source: string; access: 'synthetic' | 'owner-approved'; expiresAt?: number }
export type AcademyEvaluation = { agent: AgentAddress; programVersion: string; criterionVersion: string; materials: AcademyMaterial[];
  evaluatedAt: number; expiresAt: number; result: 'passed' | 'failed'; retraining: boolean }
export type AgentAddress = { id: string; version: string }
export type FactoryPassport = {
  name: string; specialization: string; purpose: string; benefit: string; instructions: string;
  responsibilities: string[]; boundaries: string[]; models: string[]; tools: FactoryTool[];
  dataScopes: FactoryScope[]; transfer: FactoryTransfer[]; budgetCents: number; quality: string[];
  suspendWhen: string[]; academy: AcademyPlan
}
export type FactoryVersion = { version: string; createdAt: number; passport: FactoryPassport }
export type FactoryCard = AgentAddress & { name: string; specialization: string; state: FactoryState;
  builtin?: AgentRole; model?: string; cost: AgentCost; active: number }
export type FactoryProposal = { id: string; reason: string; state: 'proposed' | 'approved' | 'rejected';
  revision: number; createdAt: number; decidedAt?: number; passport: FactoryPassport }
export type FactoryTrial = { id: string; sender: AgentAddress; recipient: AgentAddress; model: string; task: string;
  expected: string; state: TaskState; startedAt: number; finishedAt?: number; cost: AgentCost; budgetCents: number;
  result?: { answer: string; limitations: string; evidence: string[]; criterionMet: boolean }; error?: ErrorCode }
export type FactoryEvent = { at: number; actor: 'owner' | 'master' | 'runtime'; kind: 'proposed' | 'edited' | 'approved' |
  'rejected' | 'revised' | 'paused' | 'isolated' | 'retired' | 'resumed' | 'assigned' | 'cancel_requested' |
  'reserved' | 'completed' | 'cancelled' | 'failed' | 'interrupted' | 'restored'; agent: string; version?: string; assignment?: string }
export type FactoryOverview = { agents: FactoryCard[]; halted: boolean; pending: number; cost: AgentCost; production: { active: number; completed: number };
  trials: { active: number; completed: number } }
export type FactoryView = FactoryOverview & { models: ModelOption[]; proposals: FactoryProposal[]; events: FactoryEvent[] }
export type FactoryDetail = { card: FactoryCard; versions: FactoryVersion[]; trials: FactoryTrial[];
  production: { task: string; version: string; phase: string; model: string; state: TaskState }[] }
export type FactoryCommand =
  | { action: 'edit' | 'approve'; id: string; revision: number; passport: FactoryPassport; confirmed: true }
  | { action: 'reject'; id: string; revision: number; confirmed: true }
  | { action: 'revise'; id: string; version: string; passport: FactoryPassport; confirmed: true }
  | { action: 'pause' | 'isolate' | 'retire' | 'resume'; id: string; version: string; confirmed: true }
  | { action: 'trial'; id: string; version: string; assignment: string; model: string; task: string; expected: string;
      locale: Locale; budgetCents: number; cloud: boolean; confirmed: true }
  | { action: 'cancel'; assignment: string; confirmed: true }

const needPattern = /^(?:(?:мансур|мансұр)[,!]?\s+)?(?:предложи (?:нового )?агента|создай (?:нового )?агента|нужен (?:агент|специалист)|жаңа агент ұсын|агент ұсын|агент құр|маман керек)\s*[:—-]?\s+(.+)$/iu
const systemQuestion = /^(?:(?:мансур|мансұр)[,!]?\s+)?(?:(?:сколько|какие) (?:у нас |у тебя )?агент(?:ов|ы)|(?:покажи|открой) реестр агентов|(?:статус|состояние|специализации|доступность|расходы|результаты|назначения|(?:(?:текущие|выполняемые) )?задачи) агентов|что (?:делают|выполняют) агенты|агенттер (?:тізімі|күйі|шығыны|нәтижесі|тапсырмалары)|(?:бізде |менде )?қанша агент|қандай агенттер)(?:\s+(?:сейчас|доступны|работают|бар|қазір|қолжетімді|жұмыс істейді))?[?.!]*$/iu

export function factoryDialogueIntent(text: string) {
  const clean = text.trim()
  const need = needPattern.exec(clean)?.[1]?.replace(/[.!?]+$/u, '').trim()
  if (need && need.length <= 220) return { kind: 'proposal' as const, need }
  if (systemQuestion.test(clean)) return { kind: 'overview' as const }
}
