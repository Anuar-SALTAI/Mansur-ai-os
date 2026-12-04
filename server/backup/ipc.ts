import { randomUUID } from 'node:crypto'
import type { BackupProblem, BackupRequest, BackupResponse } from '../../shared/backup.ts'
import { BackupError } from './error.ts'

export type BackupClient = (request: BackupRequest) => Promise<BackupResponse>

export function connectedBackup(stop: () => void): BackupClient | undefined {
  if (!process.send || !process.connected) return
  const pending = new Map<string, { receive: (message: { payload?: BackupResponse; problem?: BackupProblem }) => void }>()
  process.on('message', (value: unknown) => {
    if (!value || typeof value !== 'object') return
    const message = value as { backup?: string; id?: string; payload?: BackupResponse; problem?: BackupProblem }
    if (message.backup === 'stop') { stop(); return }
    if (message.backup === 'response' && typeof message.id === 'string') pending.get(message.id)?.receive(message)
  })
  process.once('disconnect', () => {
    for (const item of pending.values()) item.receive({ problem: 'unavailable' })
    stop()
  })
  return (request) => new Promise((resolve, reject) => {
    if (!process.connected || !process.send || pending.size >= 8) {
      reject(new BackupError(pending.size >= 8 ? 'busy' : 'unavailable'))
      return
    }
    const id = randomUUID()
    const finish = (message: { payload?: BackupResponse; problem?: BackupProblem }) => {
      clearTimeout(timer)
      pending.delete(id)
      if (message.payload) resolve(message.payload)
      else reject(new BackupError(message.problem ?? 'unavailable'))
    }
    const timer = setTimeout(() => finish({ problem: 'unavailable' }), 240_000)
    timer.unref()
    pending.set(id, { receive: finish })
    process.send({ backup: 'request', id, request }, (error) => { if (error) finish({ problem: 'unavailable' }) })
  })
}
