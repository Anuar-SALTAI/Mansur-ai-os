import { API, type BudgetLimit, type CloudConsentMode, type Conversation, type ConversationDetail, type ConversationPage, type ErrorCode, type Limits, type Locale, type ReplyProfile, type Settings, type TurnEvent } from '../shared/protocol'

import type { Transcribed, VoiceReport, VoiceSettings, VoiceTiming } from '../shared/voice'

export class ApiError extends Error {
  readonly code: ErrorCode
  readonly budget?: BudgetLimit
  constructor(code: ErrorCode, budget?: BudgetLimit) {
    super(code)
    this.code = code
    this.budget = budget
  }
}

async function request(path: string, token?: string, init?: RequestInit) {
  let response: Response
  try {
    response = await fetch(API + path, {
      ...init, credentials: 'omit', redirect: 'error', cache: 'no-store',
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
    const failure = await response.json().catch(() => null) as { error?: ErrorCode; budget?: BudgetLimit } | null
    throw new ApiError(failure?.error ?? 'server_error', failure?.budget)
  }
  return response
}

const beforeQuery = (before?: string) => before ? `?before=${encodeURIComponent(before)}` : ''

export async function login(password: string) {
  const response = await request('/session', undefined, { method: 'POST', body: JSON.stringify({ password }) })
  return (await response.json() as { token: string }).token
}

export function conversationApi(token: string) {
  return {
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
    async stream(id: string, turnId: string, text: string, locale: Locale, cloudConsent: boolean, signal: AbortSignal, onEvent: (event: TurnEvent) => void, continuedFrom?: string, voiceSession?: string, handsFree?: boolean, voiceTiming?: VoiceTiming) {
      const res = await request(`/conversations/${id}/turns`, token, {
        method: 'POST', body: JSON.stringify({ turnId, text: continuedFrom ? undefined : text, locale, cloudConsent, continuedFrom, voiceSession, handsFree, voiceTiming }), signal,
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
