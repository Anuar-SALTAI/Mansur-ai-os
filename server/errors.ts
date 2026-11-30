import type { ErrorCode } from '../shared/protocol.ts'

export class CoreError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode) {
    super(code)
    this.code = code
  }
}
