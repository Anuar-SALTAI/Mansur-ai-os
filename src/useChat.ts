import { useRef, useState } from 'react'
import type { ConversationDetail, ConversationPage, ErrorCode, Locale, ProviderStatus, Turn } from '../shared/protocol'
import { ApiError, conversationApi, login } from './api'
import { useStore } from './store'
import { BOOT_DURATION } from './ui/Boot'

type Client = ReturnType<typeof conversationApi>
type Pending = { conversationId: string; turnId: string; abort: AbortController; started: boolean }
const emptyHistory: ConversationPage = { conversations: [], hasOlder: false }

function codeOf(error: unknown): ErrorCode {
  return error instanceof ApiError ? error.code : 'connection_lost'
}

export function useChat(locale: Locale) {
  const client = useRef<Client | null>(null)
  const lock = useRef(false)
  const pending = useRef<Pending | null>(null)
  const [provider, setProvider] = useState<ProviderStatus | null>(null)
  const [history, setHistory] = useState(emptyHistory)
  const [detail, setDetail] = useState<ConversationDetail | null>(null)
  const [error, setError] = useState<ErrorCode | null>(null)
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState<Turn | null>(null)
  const [stopping, setStopping] = useState(false)
  const setPhase = useStore((state) => state.setPhase)

  async function run(work: () => Promise<void>) {
    if (lock.current) return false
    lock.current = true
    setBusy(true)
    setError(null)
    try {
      await work()
      return true
    } catch (failure) {
      const code = codeOf(failure)
      setError(code)
      if (code === 'unauthorized' || !client.current) {
        client.current = null
        setProvider(null)
        setHistory(emptyHistory)
        setDetail(null)
        setPhase('offline')
      }
      return false
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  const authenticate = (password: string) => run(async () => {
    const api = conversationApi(await login(password))
    const [status, page] = await Promise.all([api.provider(), api.list()])
    const selected = page.conversations.at(0)
    const thread = selected ? await api.detail(selected.id) : null
    client.current = api
    setPhase('boot')
    setProvider(status)
    setHistory(page)
    setDetail(thread)
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 250 : BOOT_DURATION
    await new Promise((resolve) => window.setTimeout(resolve, delay))
    setPhase('dormant')
  })

  const open = (id: string) => run(async () => {
    if (client.current) setDetail(await client.current.detail(id))
  })

  const create = () => run(async () => {
    const api = client.current
    if (!api) return
    const conversation = await api.create()
    setDetail({ conversation, turns: [], hasOlder: false })
    setHistory(await api.list())
  })

  const remove = (id: string) => run(async () => {
    const api = client.current
    if (!api) return
    await api.delete(id)
    setDetail(null)
    const page = await api.list()
    setHistory(page)
    const selected = page.conversations.at(0)
    if (selected) setDetail(await api.detail(selected.id))
  })

  const olderConversations = () => run(async () => {
    if (!client.current || !history.hasOlder) return
    const page = await client.current.list(history.conversations.at(-1)?.id)
    const previous = new Set(history.conversations.map(({ id }) => id))
    setHistory({ conversations: [...history.conversations, ...page.conversations.filter(({ id }) => !previous.has(id))], hasOlder: page.hasOlder })
  })

  const olderTurns = () => run(async () => {
    if (!client.current || !detail?.hasOlder) return
    const page = await client.current.detail(detail.conversation.id, detail.turns[0].id)
    setDetail({ ...page, turns: [...page.turns, ...detail.turns] })
  })

  const send = (text: string) => run(async () => {
    const api = client.current
    if (!api) return
    const conversation = detail?.conversation ?? await api.create()
    if (!detail) setDetail({ conversation, turns: [], hasOlder: false })
    const id = conversation.id
    const turnId = crypto.randomUUID()
    const current = { conversationId: id, turnId, abort: new AbortController(), started: false }
    pending.current = current
    let turn: Turn = { id: turnId, conversationId: id, input: text, output: '', status: 'running', error: null }
    setActive(turn)
    setPhase('thinking')
    try {
      await api.stream(id, turnId, text, locale, current.abort.signal, (event) => {
        if (pending.current !== current) return
        if (event.type === 'started') current.started = true
        if (event.type === 'delta') {
          setPhase('speaking')
          turn = { ...turn, output: turn.output + event.delta }
        }
        if (event.type === 'finished') turn = { ...turn, status: event.status, error: event.error }
        setActive(turn)
      })
      const finalTurn = turn
      setDetail((view) => view?.conversation.id === id ? { ...view, turns: [...view.turns, finalTurn] } : view)
    } catch (failure) {
      if (current.abort.signal.aborted || current.started) {
        // A lost response can still have a durable outcome on the server.
        const recovered = await api.detail(id).catch(() => null)
        if (recovered) setDetail(recovered)
      }
      if (!current.abort.signal.aborted) throw failure
    } finally {
      pending.current = null
      setStopping(false)
      setActive(null)
      setPhase('dormant')
    }
    const [page, status] = await Promise.all([api.list(), api.provider()])
    setHistory(page)
    setProvider(status)
  })

  async function stop() {
    const current = pending.current
    const api = client.current
    if (!current || !api) return
    setStopping(true)
    if (!current.started) {
      current.abort.abort()
      return
    }
    try {
      await api.cancel(current.conversationId, current.turnId)
    } catch {
      current.abort.abort()
    }
  }

  return { provider, history, detail, active, error, busy, stopping, authenticate, open, create, remove, olderConversations, olderTurns, send, stop }
}
