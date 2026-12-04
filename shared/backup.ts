export const backupTargets = ['local', 'secondary', 'offsite'] as const
export type BackupTarget = typeof backupTargets[number]
export type BackupProblem = 'locked' | 'unavailable' | 'space' | 'bad_archive' | 'incompatible' | 'secret' | 'integrity' | 'busy' | 'invalid'
export type BackupPolicy = { automatic: boolean; retentionDays: number; targets: BackupTarget[] }
export type ArchiveInfo = {
  id: string; createdAt: number; appVersion: string; schemaVersion: number; bytes: number; verifiedAt?: number
}
export type BackupLocation = { id: BackupTarget; path: string; separateVolume: boolean | null; available: boolean; archives: ArchiveInfo[] }
export type BackupReport = {
  policy: BackupPolicy; unlocked: boolean; busy: boolean; missed: BackupTarget[]; locations: BackupLocation[]
  problems: Partial<Record<BackupTarget, BackupProblem>>; restoredAt?: number; restoreProblem?: BackupProblem
  finance?: { archivedAt: number; restoredAt: number }
}
export type BackupManifest = {
  version: 1; id: string; createdAt: number; appVersion: string; schemaVersion: number
  components: { id: 'sqlite'; bytes: number; sha256: string }[]
}
export type BackupRequest =
  | { action: 'report' }
  | { action: 'unlock'; passphrase: string }
  | { action: 'lock' }
  | { action: 'policy'; policy: BackupPolicy }
  | { action: 'create'; targets: BackupTarget[] }
  | { action: 'verify' | 'prepare'; target: BackupTarget; id: string; passphrase: string }
  | { action: 'restore'; ticket: string; confirmed: true }
export type BackupResponse = { report: BackupReport } | { archive: ArchiveInfo } |
  { ticket: string; manifest: BackupManifest; expiresAt: number } | { restartRequired: true }

export const archiveId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
export function validPassphrase(value: unknown): value is string {
  return typeof value === 'string' && Array.from(value).length >= 16 && value.length <= 256 && value.trim().length >= 16
}
export function readBackupTargets(value: unknown): BackupTarget[] | undefined {
  if (Array.isArray(value) && value.length > 0 && value.length <= backupTargets.length &&
    new Set(value).size === value.length && value.every((item) => backupTargets.includes(item))) return value
}
export function readBackupPolicy(input: unknown): BackupPolicy | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { automatic, retentionDays, targets } = input as Record<string, unknown>
  const chosen = readBackupTargets(targets)
  if (typeof automatic === 'boolean' && typeof retentionDays === 'number' && Number.isInteger(retentionDays) &&
    retentionDays >= 1 && retentionDays <= 365 && chosen) return { automatic, retentionDays, targets: chosen }
}
export function readBackupRequest(input: unknown): BackupRequest | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { action, target, id, ticket, confirmed, passphrase, policy, targets } = input as Record<string, unknown>
  if (action === 'report' || action === 'lock') return { action }
  if (action === 'unlock' && validPassphrase(passphrase)) return { action, passphrase }
  if (action === 'policy') {
    const read = readBackupPolicy(policy)
    if (read) return { action, policy: read }
  }
  if (action === 'create') {
    const read = readBackupTargets(targets)
    if (read) return { action, targets: read }
  }
  if ((action === 'verify' || action === 'prepare') && backupTargets.some((item) => item === target) &&
    typeof id === 'string' && archiveId.test(id) && validPassphrase(passphrase)) return { action, target: target as BackupTarget, id, passphrase }
  if (action === 'restore' && confirmed === true && typeof ticket === 'string' && archiveId.test(ticket)) return { action, ticket, confirmed }
}
