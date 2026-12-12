import type { SystemDiagnostics } from '../shared/diagnostics'
import type { AccountabilityView } from '../shared/accountability'
import type { AcademyBlock, AcademyView, StudyMaterial } from '../shared/academy'
import type { FactoryCommand, FactoryDetail, FactoryView } from '../shared/factory'
import type { AgentControl, AgentPreferences, AgentRequest, AgentTask, AgentView } from '../shared/agents'
import type { AutonomyView, ScheduleConfig, ScheduleDetails } from '../shared/autonomy'
import type { RemoteCommand, RemoteView } from '../shared/remote'
import type { InternetMode, InternetProvider, ResearchInput } from '../shared/internet'
import type { DocumentInfo, DocumentView, ReadProblem } from '../shared/knowledge'
import type { LearningEstimate, LearningLocalCheck, LearningModel, LearningRun } from '../shared/learning'
import type { BackupProblem, BackupRequest, BackupResponse } from '../shared/backup'
import type { MemoryActivity, MemoryCategory, MemoryDraft, MemoryEntry, MemoryPage, MemoryPolicy, MemoryPreview, MemoryRevision, MemorySource } from '../shared/persistent-memory'
import { API, type BudgetLimit, type CloudConsentMode, type Conversation, type ConversationDetail, type ConversationPage, type ErrorCode, type Limits, type Locale, type ReplyProfile, type Settings, type TurnEvent } from '../shared/protocol'

import type { Transcribed, VoiceReport, VoiceSettings, VoiceTiming } from '../shared/voice'

export class ApiError extends Error {
  readonly code: ErrorCode
  readonly budget?: BudgetLimit
  readonly problem?: BackupProblem
  readonly academyReason?: AcademyBlock
  readonly documentProblem?: ReadProblem
  constructor(code: ErrorCode, budget?: BudgetLimit, problem?: BackupProblem, academyReason?: AcademyBlock, documentProblem?: ReadProblem) {
    super(code)
    this.code = code
    this.budget = budget
    this.problem = problem
    this.academyReason = academyReason
    this.documentProblem = documentProblem
  }
}

async function request(path: string, token?: string, init?: RequestInit) {
  let response: Response
  try {
    response = await fetch(API + path, {
      ...init, credentials: init?.credentials ?? 'omit', redirect: 'error', cache: 'no-store',
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    })
  } catch {
    throw new ApiError('connection_lost')
  }
  if (!response.ok) {
    const failure = await response.json().catch(() => null) as { error?: ErrorCode; budget?: BudgetLimit; problem?: BackupProblem; academyReason?: AcademyBlock; documentProblem?: ReadProblem } | null
    throw new ApiError(failure?.error ?? 'server_error', failure?.budget, failure?.problem, failure?.academyReason, failure?.documentProblem)
  }
  return response
}

const beforeQuery = (before?: string) => before ? `?before=${encodeURIComponent(before)}` : ''

export async function login(password: string) {
  const response = await request('/session', undefined, { method: 'POST', body: JSON.stringify({ password }),
    ...(window.location.protocol === 'https:' && { credentials: 'same-origin' }) })
  return (await response.json() as { token: string }).token
}

export function conversationApi(token: string) {
  return {
    remote: {
      view: async () => (await request('/remote', token)).json() as Promise<RemoteView>,
      manage: async (command: RemoteCommand) => (await request('/remote', token, {
        method: 'POST', body: JSON.stringify(command),
      })).json() as Promise<{ view: RemoteView; code?: string; expires?: number }>,
      disconnect: async () => { await request('/remote/logout', token, { method: 'POST', credentials: 'same-origin' }) },
    },
    autonomy: {
      view: async () => (await request('/autonomy', token)).json() as Promise<AutonomyView>,
      details: async (id: string) => (await request('/autonomy/runs/' + encodeURIComponent(id), token)).json() as Promise<ScheduleDetails>,
      control: async (action: 'pause' | 'delete' | 'cancel' | 'read', id?: string) =>
        (await request('/autonomy', token, { method: 'POST', body: JSON.stringify({ action, id, confirmed: true }) })).json() as Promise<AutonomyView>,
      save: async (config: ScheduleConfig & { id?: string; revision?: number }, approvals: ScheduleApprovals) =>
        (await request('/autonomy', token, { method: 'PUT', body: JSON.stringify({ ...config, ...approvals }) })).json() as Promise<AutonomyView>,
      resume: async (id: string, revision: number, approvals: ScheduleApprovals) =>
        (await request('/autonomy/resume', token, { method: 'POST', body: JSON.stringify({ id, revision, ...approvals }) })).json() as Promise<AutonomyView>,
    },
    accountability: {
      view: async () => (await request('/accountability', token)).json() as Promise<AccountabilityView>,
      manage: async (command: Record<string, unknown>) => (await request('/accountability', token, {
        method: 'POST', body: JSON.stringify(command),
      })).json() as Promise<AccountabilityView>,
    },
    academy: {
      view: async () => (await request('/agent-academy', token)).json() as Promise<AcademyView>,
      material: async (id: string,version: number) =>
        (await request('/agent-academy/materials/'+encodeURIComponent(id)+'/'+version,token)).json() as Promise<StudyMaterial>,
      manage: async (command: Record<string, unknown>) => (await request('/agent-academy', token, {
        method: 'POST', body: JSON.stringify(command),
      })).json() as Promise<{ id: string }>,
    },
    factory: {
      view: async () => (await request('/agent-factory', token)).json() as Promise<FactoryView>,
      detail: async (id: string) =>
        (await request('/agent-factory/agents/' + encodeURIComponent(id), token)).json() as Promise<FactoryDetail>,
      propose: async (specialization: string, locale: Locale) => (await request('/agent-factory/proposals', token, {
        method: 'POST', body: JSON.stringify({ specialization, locale }),
      })).json() as Promise<{ id: string; existing: boolean }>,
      manage: async (command: FactoryCommand) => (await request('/agent-factory/manage', token, {
        method: 'POST', body: JSON.stringify(command),
      })).json() as Promise<{ id: string }>,
    },
    agents: {
      systemDiagnostics: async () => (await request('/diagnostics',token)).json() as Promise<SystemDiagnostics>,
      learningRuns: async (id: string) => (await request('/research-documents/'+encodeURIComponent(id)+'/learning',token)).json() as
        Promise<{id:string;state:LearningRun['state'];at:number;done:number}[]>,
      estimateLearning: async (id: string,values: {locale:Locale;goal:string;preset:boolean;researcher:LearningModel;reviewer:LearningModel}) =>
        (await request('/research-documents/'+encodeURIComponent(id)+'/learning/quote',token,{method:'POST',body:JSON.stringify(values)})).json() as Promise<LearningEstimate>,
      startLearning: async (id: string,values: {locale:Locale;goal:string;preset:boolean;researcher?:LearningModel;reviewer?:LearningModel;
        quote?:string;maximumNanos?:number;cloudConsent?:true}) =>
        (await request('/research-documents/'+encodeURIComponent(id)+'/learning',token,{method:'POST',body:JSON.stringify({...values,confirmed:true})})).json() as Promise<LearningRun>,
      learning: async (id: string,values?: Record<string,unknown>) => (await request('/professional-learning/'+encodeURIComponent(id),token,
        values && {method:'POST',body:JSON.stringify({...values,confirmed:true})})).json() as Promise<LearningRun>,
      learningDiagnostics: async (id:string) =>
        (await request('/professional-learning/'+encodeURIComponent(id)+'/diagnostic',token)).json() as Promise<LearningLocalCheck[]>,
      estimateSynthesis: async (id:string,module:number) => (await request('/professional-learning/'+encodeURIComponent(id)+'/synthesis/quote',token,
        {method:'POST',body:JSON.stringify({module})})).json() as Promise<LearningEstimate>,
      startSynthesis: async (id:string,module:number,estimate:LearningEstimate) => (await request('/professional-learning/'+encodeURIComponent(id)+'/synthesis',token,
        {method:'POST',body:JSON.stringify({module,quote:estimate.quote,maximumNanos:estimate.maximumNanos,confirmed:true,cloudConsent:true})})).json() as Promise<LearningRun>,
      documents: async () => (await request('/research-documents',token)).json() as Promise<DocumentInfo[]>,
      document: async (id: string, query = '', offset = 0) => {
        const params = new URLSearchParams({q:query,offset:String(offset)})
        return (await request('/research-documents/'+encodeURIComponent(id)+'?'+params,token)).json() as Promise<DocumentView>
      },
      importDocument: async (file: File, mime: string) => {
        const params = new URLSearchParams({name:file.name})
        return (await request('/research-documents?'+params,token,{method:'POST',body:file,headers:{'Content-Type':mime}})).json() as Promise<DocumentInfo>
      },
      removeDocument: async (id: string) => { await request('/research-documents/'+encodeURIComponent(id),token,{method:'DELETE'}) },
      preferences: async (settings: AgentPreferences, confirmed: boolean) => (await request('/agents/preferences', token, {
        method: 'PUT', body: JSON.stringify({ ...settings, confirmed }),
      })).json() as Promise<AgentPreferences>,
      accept: async (proposal: { id: string; conversation: string; locale: Locale; cloud: boolean; web: boolean }) =>
        (await request('/agents/proposals', token, { method: 'POST', body: JSON.stringify(proposal) })).json() as Promise<{ id: string }>,
      view: async () => (await request('/agents', token)).json() as Promise<AgentView>,
      detail: async (id: string) => (await request('/agents/tasks/' + encodeURIComponent(id), token)).json() as Promise<AgentTask>,
      start: async (task: AgentRequest) => (await request('/agents/tasks', token, {
        method: 'POST', body: JSON.stringify(task),
      })).json() as Promise<{ id: string }>,
      control: async (control: AgentControl) => (await request('/agents/control', token, {
        method: 'POST', body: JSON.stringify({ ...control, confirmed: true }),
      })).json() as Promise<AgentView>,
    },
    backup: {
      call: async (action: BackupRequest) => (await request('/backup', token, action.action === 'report' ? undefined : {
        method: 'POST', body: JSON.stringify(action),
      })).json() as Promise<BackupResponse>,
      finance: async (costNanos: number, confirmed: boolean) => {
        await request('/backup/finance', token, { method: 'POST', body: JSON.stringify({ costNanos, confirmed }) })
      },
    },
    memory: {
      page: async (text: string, category: MemoryCategory | '', offset: number, conversation?: string) => {
        const query = new URLSearchParams({ q: text, offset: String(offset) })
        if (category) query.set('category', category)
        if (conversation) query.set('conversation', conversation)
        return (await request(`/memory?${query}`, token)).json() as Promise<MemoryPage>
      },
      preview: async (text: string, conversation?: string) => (await request('/memory/command', token, {
        method: 'POST', body: JSON.stringify({ text, conversation }),
      })).json() as Promise<MemoryPreview>,
      save: async (draft: MemoryDraft, confirmed: boolean, source?: MemorySource, existing?: Pick<MemoryEntry, 'id' | 'revision'>) =>
        (await request(existing ? `/memory/${existing.id}` : '/memory', token, {
          method: existing ? 'PUT' : 'POST', body: JSON.stringify({ ...draft, confirmed, source, revision: existing?.revision }),
        })).json() as Promise<MemoryEntry>,
      remove: async (entry: Pick<MemoryEntry, 'id' | 'revision'>, confirmed: boolean) => {
        await request(`/memory/${entry.id}`, token, { method: 'DELETE', body: JSON.stringify({ revision: entry.revision, confirmed }) })
      },
      policy: async (policy: MemoryPolicy, confirmed: boolean, autoConfirmed = false, speechConfirmed = false) => (await request('/memory/policy', token, {
        method: 'PUT', body: JSON.stringify({ ...policy, confirmed, autoConfirmed, speechConfirmed }),
      })).json() as Promise<MemoryPolicy>,
      onboarding: async (text: string) => (await request('/memory/onboarding', token, {
        method: 'POST', body: JSON.stringify({ text }),
      })).json() as Promise<MemoryActivity>,
      resolve: async (ids: string[], accept: boolean, confirmed: boolean, sensitiveConfirmed: boolean) =>
        (await request('/memory/proposals', token, {
          method: 'POST', body: JSON.stringify({ ids, accept, confirmed, sensitiveConfirmed }),
        })).json() as Promise<{ processed: number; saved: number; entries: Pick<MemoryEntry, 'id' | 'title' | 'text' | 'revision' | 'project'>[] }>,
      revisions: async (id: string) => (await request(`/memory/${id}/revisions`, token)).json() as Promise<MemoryRevision[]>,
      dialogue: async (id: string, enabled: boolean) => (await request(`/conversations/${id}/memory`, token, {
        method: 'PUT', body: JSON.stringify({ enabled }),
      })).json() as Promise<{ memoryEnabled: boolean }>,
      export: async () => (await request('/memory/export', token)).blob(),
    },
    voice: {
      report: async () => (await request('/voice/settings', token, { signal: AbortSignal.timeout(5_000) })).json() as Promise<VoiceReport>,
      save: async (settings: VoiceSettings) => (await request('/voice/settings', token, {
        method: 'PUT', body: JSON.stringify(settings),
      })).json() as Promise<VoiceReport>,
      transcribe: async (conversation: string, operation: string, wav: ArrayBuffer, signal: AbortSignal) =>
        (await request('/voice/transcribe?' + new URLSearchParams({ conversation, operation }), token, {
          method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav, signal,
        })).json() as Promise<Transcribed>,
      speak: async (operation: string, locale: Locale, signal: AbortSignal,
        target?: { conversation: string; turn: string; automatic: boolean }) =>
        (await request('/voice/speak', token, {
          method: 'POST', body: JSON.stringify({ ...target, operation, locale }), signal,
        })).blob(),
    },
    settings: async () => (await request('/settings', token)).json() as Promise<Settings>,
    internet: async (mode: InternetMode, provider: InternetProvider, confirmed: boolean) => (await request('/settings/internet', token, {
      method: 'PUT', body: JSON.stringify({ mode, provider, confirmed }),
    })).json() as Promise<Settings>,
    replyProfile: async (profile: ReplyProfile) => (await request('/settings/reply-profile', token, {
      method: 'PUT', body: JSON.stringify({ profile }),
    })).json() as Promise<Settings>,
    setCloudConsentMode: async (mode: CloudConsentMode, confirmed: boolean) => (await request('/settings/cloud-consent', token, {
      method: 'PUT', body: JSON.stringify({ mode, confirmed }),
    })).json() as Promise<Settings>,
    cloudConsent: async (id: string, allowed?: boolean) =>
      (await request(`/conversations/${id}/cloud-consent`, token, allowed === undefined ? undefined : {
        method: 'PUT', body: JSON.stringify({ allowed }),
      })).json() as Promise<Pick<Conversation, 'cloudTextAllowed'>>,
    limits: async (limits: Limits) => (await request('/settings', token, {
      method: 'PUT', body: JSON.stringify(limits),
    })).json() as Promise<Settings>,
    reconcile: async (id: string, costNanos: number) => (await request('/billing/reconcile', token, {
      method: 'POST', body: JSON.stringify({ id, costNanos, verified: true }),
    })).json() as Promise<Settings>,
    list: async (before?: string) => (await request('/conversations' + beforeQuery(before), token)).json() as Promise<ConversationPage>,
    create: async (model: string, cloudConsent: boolean) => (await request('/conversations', token, {
      method: 'POST', body: JSON.stringify({ model, cloudConsent }),
    })).json() as Promise<Conversation>,
    detail: async (id: string, before?: string) =>
      (await request(`/conversations/${id}` + beforeQuery(before), token)).json() as Promise<ConversationDetail>,
    delete: async (id: string) => { await request(`/conversations/${id}`, token, { method: 'DELETE' }) },
    cancel: async (id: string, turnId: string) =>
      { await request(`/conversations/${id}/turns/${turnId}/cancel`, token, { method: 'POST' }) },
    async stream(id: string, turnId: string, text: string, locale: Locale, cloudConsent: boolean, signal: AbortSignal, onEvent: (event: TurnEvent) => void, continuedFrom?: string, voiceSession?: string, handsFree?: boolean, voiceTiming?: VoiceTiming, memoryReview?: boolean, research?: ResearchInput, direct?: true) {
      const res = await request(`/conversations/${id}/turns`, token, {
        method: 'POST', body: JSON.stringify({ turnId, text: continuedFrom ? undefined : text, locale, cloudConsent, continuedFrom, voiceSession, handsFree, voiceTiming, memoryReview, research, direct }), signal,
      })
      if (!res.body || !res.headers.get('content-type')?.startsWith('application/x-ndjson')) throw new ApiError('connection_lost')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      let finished = false
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          pending += decoder.decode(value, { stream: true })
          const lines = pending.split('\n')
          pending = lines.pop() ?? ''
          for (const line of lines) {
            if (!line || finished) continue
            const event = JSON.parse(line) as TurnEvent
            if (event.turnId !== turnId || event.conversationId !== id) continue
            onEvent(event)
            finished = event.type === 'finished'
          }
          if (pending.length > 128 * 1024) throw new ApiError('connection_lost')
        }
        if (!finished) throw new ApiError('connection_lost')
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    },
  }
}

export type ScheduleApprovals = { confirmed: boolean; confirmCloud: boolean; confirmInternet: boolean; confirmPaid: boolean }
