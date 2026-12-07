import type { MemoryActivity } from '../shared/persistent-memory'
import type { InternetMode, InternetProvider, ResearchInput, ResearchProgress } from '../shared/internet'
import type { VoiceTiming } from '../shared/voice'
import { useCallback, useRef, useState } from 'react'
import { MOCK_MODEL, type BudgetLimit, type CloudConsentMode, type Conversation, type ConversationDetail, type ConversationPage, type ErrorCode, type Limits, type Locale, type ReplyProfile, type Settings, type Turn } from '../shared/protocol'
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
  const [memory, setMemory] = useState<Client['memory']>()
  const [voice, setVoice] = useState<Client['voice']>()
  const [accountability,setAccountability] = useState<Client['accountability']>()
  const [academy, setAcademy] = useState<Client['academy']>()
  const [factory, setFactory] = useState<Client['factory']>()
  const [agents, setAgents] = useState<Client['agents']>()
  const [autonomy, setAutonomy] = useState<Client['autonomy']>()
  const [backup, setBackup] = useState<Client['backup']>()
  const [remote, setRemote] = useState<Client['remote']>()
  const [settings, setSettings] = useState<Settings | null>(null)
  const [history, setHistory] = useState(emptyHistory)
  const [detail, setDetail] = useState<ConversationDetail | null>(null)
  const [budget, setBudget] = useState<BudgetLimit>()
  const [error, setError] = useState<ErrorCode | null>(null)
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState<Turn | null>(null)
  const [researchStage, setResearchStage] = useState<ResearchProgress>()
  const [memoryActivity, setMemoryActivity] = useState<MemoryActivity>()
  const [newReply, setNewReply] = useState<{ conversation: string; turn: string } | null>(null)
  const [stopping, setStopping] = useState(false)
  const setPhase = useStore((state) => state.setPhase)

  async function run(work: () => Promise<void>) {
    if (lock.current) return false
    lock.current = true
    setBusy(true)
    setError(null)
    setBudget(undefined)
    try {
      await work()
      return true
    } catch (failure) {
      const code = codeOf(failure)
      setError(code)
      setBudget(failure instanceof ApiError ? failure.budget : undefined)
      if (code === 'unauthorized' || !client.current) {
        client.current = null
        setVoice(undefined)
        setMemory(undefined)
        setBackup(undefined)
        setRemote(undefined)
        setAgents(undefined)
        setAccountability(undefined)
        setAcademy(undefined)
        setFactory(undefined)
        setAutonomy(undefined)
        setSettings(null)
        setHistory(emptyHistory)
        setDetail(null)
        setNewReply(null)
        setPhase('offline')
      }
      return false
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  function updateConversationConsent(id: string, cloudTextAllowed: boolean) {
    setDetail((view) => view?.conversation.id === id
      ? { ...view, conversation: { ...view.conversation, cloudTextAllowed } } : view)
  }

  async function syncSettings(api: Client, conversation?: Conversation) {
    const [configuration, consent] = await Promise.all([
      api.settings(),
      conversation && conversation.model !== MOCK_MODEL ? api.cloudConsent(conversation.id).catch(() => null) : null,
    ])
    setSettings(configuration)
    if (conversation && consent) updateConversationConsent(conversation.id, consent.cloudTextAllowed)
  }

  const authenticate = (password: string) => run(async () => {
    const api = conversationApi(await login(password))
    const [configuration, page] = await Promise.all([api.settings(), api.list()])
    const selected = page.conversations.at(0)
    const thread = selected ? await api.detail(selected.id) : null
    client.current = api
    setVoice(!configuration.remoteFlags || configuration.remoteFlags.voice ? api.voice : undefined)
    setMemory(configuration.remoteFlags ? undefined : api.memory)
    setBackup(configuration.remoteFlags ? undefined : api.backup)
    setRemote(api.remote)
    setAgents(api.agents)
    setAccountability(configuration.remoteFlags ? undefined : api.accountability)
    setAcademy(api.academy)
    setFactory(api.factory)
    setAutonomy(api.autonomy)
    setPhase('boot')
    setSettings(configuration)
    setHistory(page)
    setDetail(thread)
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 250 : BOOT_DURATION
    await new Promise((resolve) => window.setTimeout(resolve, delay))
    setPhase('dormant')
  })

  const open = (id: string) => run(async () => {
    setMemoryActivity(undefined)
    if (client.current) setDetail(await client.current.detail(id))
  })

  const create = (model: string = MOCK_MODEL, consent = false) => run(async () => {
    const api = client.current
    if (!api) return
    const conversation = await api.create(model, consent)
    setMemoryActivity(undefined)
    setDetail({ conversation, turns: [], hasOlder: false })
    setHistory(await api.list())
  })

  const remove = (id: string) => run(async () => {
    const api = client.current
    if (!api) return
    await api.delete(id)
    setMemoryActivity(undefined)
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

  const send = (text: string, consent: boolean, {
    continuedFrom, voiceSession, language = locale, originalTranscript, handsFree, voiceTiming, memoryReview, research, direct, onTiming, onCompleted,
  }: { continuedFrom?: string; voiceSession?: string; language?: Locale; originalTranscript?: string; handsFree?: boolean; voiceTiming?: VoiceTiming; memoryReview?: boolean; research?: ResearchInput; direct?: true;
    onTiming?: (totalMs: number, firstMs: number | null) => void; onCompleted?: (target: { conversation: string; turn: string }, canSpeak: boolean) => void } = {}) => run(async () => {
    const api = client.current
    if (!api) return
    setMemoryActivity(undefined)
    const conversation = detail?.conversation ?? await api.create(MOCK_MODEL, false)
    if (!detail) setDetail({ conversation, turns: [], hasOlder: false })
    const id = conversation.id
    const turnId = crypto.randomUUID()
    const current = { conversationId: id, turnId, abort: new AbortController(), started: false }
    pending.current = current
    let turn: Turn = { id: turnId, conversationId: id, input: text, output: '', status: 'running', error: null, continuedFrom: continuedFrom ?? null, originalTranscript }
    setActive(turn)
    setPhase('thinking')
    const startedAt = performance.now()
    let firstTextMs: number | null = null
    let memorySpeech = false
    let researched = false
    try {
      await api.stream(id, turnId, text, language, consent, current.abort.signal, (event) => {
        if (pending.current !== current) return
        if (event.type === 'started') {
          current.started = true
          if (event.memoryIsolated) turn = { ...turn, memoryIsolated: true }
          if (event.agentProposal || event.agentTaskId || event.scheduleDraft) {
            turn = { ...turn, agentProposal: event.agentProposal, agentTaskId: event.agentTaskId, scheduleDraft: event.scheduleDraft }
          }
          memorySpeech = Boolean(event.memorySpeech)
        }
        if (event.type === 'delta') {
          firstTextMs ??= performance.now() - startedAt
          setPhase('speaking')
          turn = { ...turn, output: turn.output + event.delta }
        }
        if (event.type === 'research') {
          researched = true
          setResearchStage(event.stage)
        }
        if (event.type === 'finished') {
          turn = { ...turn, status: event.status, error: event.error, researchSources: event.researchSources }
          setBudget(event.budget)
          if (event.budget) setError('budget_limit')
          setMemoryActivity(event.memoryActivity)
        }
        setActive(turn)
      }, continuedFrom, voiceSession, handsFree, voiceTiming, memoryReview, research, direct)
      const finalTurn = turn
      if (finalTurn.status === 'completed') {
        const target = { conversation: id, turn: turnId }
        const canSpeak = !finalTurn.memoryIsolated || memorySpeech
        if (onCompleted) onCompleted(target, canSpeak)
        else if (canSpeak) setNewReply(target)
      }
      if (finalTurn.agentProposal || finalTurn.agentTaskId) await refreshAgentTurns(id)
      else setDetail((view) => view?.conversation.id === id ? { ...view, turns: [...view.turns, finalTurn] } : view)
    } catch (failure) {
      if (current.abort.signal.aborted || current.started) {
        // A lost response can still have a durable outcome on the server.
        const recovered = await api.detail(id).catch(() => null)
        if (recovered) setDetail(recovered)
      }
      if (!current.abort.signal.aborted) throw failure
    } finally {
      onTiming?.(performance.now() - startedAt, firstTextMs)
      pending.current = null
      setStopping(false)
      setActive(null)
      setResearchStage(undefined)
      setPhase('dormant')
      if (conversation.model !== MOCK_MODEL || researched || research) {
        await syncSettings(api, conversation).catch(() => {})
      }
    }
    setHistory(await api.list())
  })

  const refreshAgentTurns = useCallback(async (conversation: string) => {
    const api = client.current
    const latest = await api?.detail(conversation).catch(() => undefined)
    if (!latest || api !== client.current) return
    setDetail((current) => {
      if (!current || current.conversation.id !== conversation) return current
      const recent = new Set(latest.turns.map(({ id }) => id))
      return { ...latest, hasOlder: current.hasOlder && latest.hasOlder,
        turns: [...current.turns.filter(({ id }) => !recent.has(id)), ...latest.turns] }
    })
  }, [])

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

  const refreshSettings = () => run(async () => {
    if (client.current) await syncSettings(client.current, detail?.conversation)
  })

  const saveConsentMode = (mode: CloudConsentMode, confirmed: boolean) => run(async () => {
    const api = client.current
    if (!api) return
    const configuration = await api.setCloudConsentMode(mode, confirmed)
    setSettings(configuration)
    const conversation = detail?.conversation
    if (conversation && conversation.model !== MOCK_MODEL) {
      const consent = await api.cloudConsent(conversation.id).catch(() => null)
      updateConversationConsent(conversation.id, consent?.cloudTextAllowed === true)
    }
  })

  const setConversationConsent = (id: string, allowed: boolean) => run(async () => {
    if (!client.current) return
    const consent = await client.current.cloudConsent(id, allowed)
    updateConversationConsent(id, consent.cloudTextAllowed)
  })

  const saveReplyProfile = (profile: ReplyProfile) => run(async () => {
    if (client.current) setSettings(await client.current.replyProfile(profile))
  })

  const saveInternet = async (mode: InternetMode, provider: InternetProvider, confirmed: boolean) => {
    const save = async () => {
      if (client.current) setSettings(await client.current.internet(mode, provider, confirmed))
    }
    if (!lock.current || mode !== 'off') return run(save)
    try { await save(); return true } catch (failure) { setError(codeOf(failure)); return false }
  }

  const saveLimits = (limits: Limits) => run(async () => {
    if (client.current) setSettings(await client.current.limits(limits))
  })

  const reconcile = (id: string, costNanos: number) => run(async () => {
    if (client.current) setSettings(await client.current.reconcile(id, costNanos))
  })

  const disconnect = () => run(async () => { if (client.current) { await client.current.remote.disconnect(); window.location.reload() } })

  return { settings, voice, memory, backup, remote, disconnect, agents, accountability, academy, factory, autonomy, memoryActivity, clearMemoryActivity: () => setMemoryActivity(undefined), newReply, history, detail, active, error, budget, busy, stopping, authenticate, open, create, remove,
    olderConversations, olderTurns, send, stop, refreshSettings, refreshAgentTurns, saveConsentMode, setConversationConsent, saveReplyProfile, saveLimits, reconcile, saveInternet, researchStage }
}
