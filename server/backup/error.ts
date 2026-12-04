import type { BackupProblem } from '../../shared/backup.ts'

export class BackupError extends Error {
  readonly problem: BackupProblem
  constructor(problem: BackupProblem) { super(problem); this.problem = problem }
}

export function backupProblem(error: unknown): BackupProblem {
  if (error instanceof BackupError) return error.problem
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC' ? 'space' : 'unavailable'
}
