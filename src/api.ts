import { API, type Conversation, type ConversationDetail, type ConversationPage, type ErrorCode, type Locale, type ProviderStatus, type TurnEvent } from '../shared/protocol'

export class ApiError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode) {
    super(code)
    this.code = code
  }
}

async function request(path: string, token?: string, init?: RequestInit) {
  let response: Response
  try {
    response = await fetch(API + path, {
      ...init, credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: {
        ...init?.headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    })
  } catch {
    throw new ApiError('connection_lost')
  }
  if (!response.ok) {
    const failure = await response.json().catch(() => null) as { error?: ErrorCode } | null
    throw new ApiError(failure?.error ?? 'server_error')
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
    provider: async () => (await request('/provider', token)).json() as Promise<ProviderStatus>,
    list: async (before?: string) => (await request('/conversations' + beforeQuery(before), token)).json() as Promise<ConversationPage>,
    create: async () => (await request('/conversations', token, { method: 'POST' })).json() as Promise<Conversation>,
    detail: async (id: string, before?: string) =>
      (await request(`/conversations/${id}` + beforeQuery(before), token)).json() as Promise<ConversationDetail>,
    delete: async (id: string) => { await request(`/conversations/${id}`, token, { method: 'DELETE' }) },
    cancel: async (id: string, turnId: string) =>
      { await request(`/conversations/${id}/turns/${turnId}/cancel`, token, { method: 'POST' }) },
    async stream(id: string, turnId: string, text: string, locale: Locale, signal: AbortSignal, onEvent: (event: TurnEvent) => void) {
      const res = await request(`/conversations/${id}/turns`, token, {
        method: 'POST', body: JSON.stringify({ turnId, text, locale }), signal,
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
