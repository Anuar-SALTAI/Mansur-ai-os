import type { BudgetLimit, ErrorCode } from '../shared/protocol.ts'

export class CoreError extends Error {
  readonly code: ErrorCode
  readonly budget?: BudgetLimit
  constructor(code: ErrorCode, budget?: BudgetLimit) {
    super(code)
    this.code = code
    this.budget = budget
  }
}
