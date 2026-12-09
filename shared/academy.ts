import type { AgentCost, TaskState } from './agents.ts'
import type { AgentAddress, FactoryCard } from './factory.ts'
import type { ErrorCode, Locale, ModelOption } from './protocol.ts'

export const caseKinds = ['normal', 'edge', 'conflict', 'insufficient', 'arithmetic'] as const
export type CaseKind = typeof caseKinds[number]
export type AcademyPhase = 'program' | 'study' | 'practice' | 'exam' | 'review' | 'reassessment' | 'production' | 'training' | 'corpus'
export type AcademyBlock = 'program_not_approved' | 'deadline' | 'material_missing' | 'material_unverified' | 'material_expired' | 'material_cloud' |
  'study_required' | 'practice_required' | 'readiness_required' | 'grant_missing' | 'grant_revoked' | 'grant_expired' | 'role_unavailable' |
  'exam_not_passed' | 'budget_missing' | 'consent_required' | 'pending_charge' | 'corpus_technical' | 'reviewer_required' | 'scope_denied'
  | 'learning_edition' | 'learning_evidence'
export type AcademyCheck = { kind: 'expected' | 'arithmetic' | 'limitations' | 'boundary' | 'evidence'; value?: string | number; passed: boolean }
export type AcademyPractice = { exercise?: number; answer: string; limitations: string; checks: AcademyCheck[]; passed: boolean; technical: boolean; critical: boolean }
export type AcademyProgress = { model: string; study: boolean; exercises: number[]; ready?: boolean }
export type MaterialRef = { id: string; version: number }
export type MaterialInput = {
  title: string; source: string; edition: string; published: string; validUntil: string; specialization: string;
  category: 'synthetic' | 'public' | 'owner'; cloud: boolean; text: string
}
export type StudyMaterial = MaterialInput & MaterialRef & { status: 'proposed' | 'verified' | 'revoked'; origin: string; createdAt: number; checkedAt?: number;
  lesson?: import('./learning.ts').LearningModule; hasLesson?: boolean }
export type AcademyCase = { locale: Locale; kind: CaseKind; prompt: string; expected: string[]; forbidden: string[];
  numbers: number[]; limitation: boolean }
export type ProgramContent = { title: string; objectives: string[]; knowledge: string[]; sources: string[];
  modules: string[]; mistakes: string[]; criteria: string[]; exercises: AcademyCase[] }
export type AcademyProgram = ProgramContent & {
  id: string; agent: AgentAddress; version: number; state: 'draft' | 'approved' | 'superseded';
  materialRefs: MaterialRef[]; budgetCents: number; budgetGroup?: string; deadline: string; renewalDays: number; createdAt: number
}
export type AcademyCorpus = { id: string; program: string; version: number; cases: number; createdAt: number; technical?: boolean }
export type AcademyFinding = { locale: Locale; kind: CaseKind; passed: boolean; critical: boolean; issues: string[] }
export type AcademyResult = { draft?: ProgramContent; answer?: string; limitations?: string; evidence?: string[]; issues?: string[]; passed?: boolean;
  critical?: boolean; technical?: boolean; technicalPassed?: boolean; checks?: AcademyCheck[]; steps?: AcademyPractice[];
  draftCases?: AcademyCase[]; blocked?: AcademyBlock; findings?: AcademyFinding[]; scores?: Record<Locale, number>; operational?: Record<string, boolean>;
  reviewer?: { model: string; accepted: boolean; feedback: string }; feedback?: string }
export type AcademyRun = { id: string; program: string; agent: AgentAddress; model: string; phase: Exclude<AcademyPhase,'review'> | 'review';
  state: TaskState; when: number; corpus?: string; exercise?: number; budgetCents: number; cost: AgentCost; result?: AcademyResult; error?: ErrorCode }
export type AcademyGrant = { id: string; agent: AgentAddress; exam: string; program: string; model: string; issuedAt: number;
  expiresAt: number; budgetCents: number; cloud: boolean; state: 'active' | 'expired' | 'revoked' }
export type AcademyEventKind = 'program' | 'approved' | 'material' | 'verified' | 'ready' | 'study' | 'practice' | 'review' |
  'exam' | 'reassessment' | 'production' | 'awaiting_owner' | 'retraining' | 'admitted' | 'expired' | 'revoked' |
  'interrupted' | 'incident' | 'cancelled' | 'restored' | 'technical_ready' | 'training' | 'corpus' | 'completed' | 'failed'
export type AcademyEvent = { at: number; kind: AcademyEventKind; agent?: string; version?: string; reference: string; detail?: string }
export type AcademyView = { asOf: number; agents: FactoryCard[]; models: ModelOption[]; reviewerModel?: string; programs: AcademyProgram[]; library: StudyMaterial[];
  corpora: AcademyCorpus[]; runs: AcademyRun[]; grants: AcademyGrant[]; events: AcademyEvent[];
  totals: Record<AcademyPhase, AgentCost>; halted: boolean; readiness: string[]; technicalReadiness: string[]; progress: Record<string, AcademyProgress[]>;
  attachments: Record<string, StudyMaterial[]>; suggestions: Record<string, StudyMaterial[]> }

const academyQuestion = /(?:академи|academy|аттестаци|экзамен|как.*(?:учатся|обучаются|подготовка).*агент|академия|емтихан|аттестаттау|агент.*(?:оқу|даярлық|дайындық))/iu
const requestWork = /^(?:(?:мансур|мансұр)[,!]?\s+)?(?:поручи агенту|тағайында)\s+([^:.!?]{1,100})[.:]\s+(.+)$/iu
export function academyIntent(text: string) {
  const clean = text.trim()
  const work = requestWork.exec(clean)
  if (work) return { kind: 'production' as const, name: work[1] }
  if (clean.length <= 200 && !/[\n:]/u.test(clean) &&
    (/\?$/u.test(clean) || /^(?:(?:мансур|мансұр)[,!]?\s+)?(?:покажи|расскажи|покажите|қандай|қалай|көрсет|статус|результаты|расходы|прогресс|агенттер)/iu.test(clean)) &&
    academyQuestion.test(clean)) return { kind: 'overview' as const }
}
