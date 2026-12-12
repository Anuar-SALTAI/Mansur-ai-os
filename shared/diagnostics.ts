export type DiagnosticState = 'ok' | 'attention' | 'error' | 'not_configured' | 'not_checked'
export type DiagnosticArea = 'sqlite' | 'contracts' | 'research' | 'roles' | 'models' | 'finance' | 'factory' |
  'academy' | 'accountability' | 'autonomy' | 'telegram' | 'tailscale' | 'backup' | 'external' | 'professional'
export type SystemDiagnostics = {
  version: 1
  schema: number | null
  checks: {area:DiagnosticArea;state:DiagnosticState;count?:number}[]
  studies: {completed:number;interrupted:number;reviewable:number}
  finance: {reservedNanos:number|null;unknownCount:number|null;restoreFence:boolean|null}
  professional: 'blocked' | 'needs_evidence' | 'requires_acceptance'
}
