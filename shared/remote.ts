export type RemoteChannel = 'android' | 'telegram' | 'whatsapp'
export type RemoteFlags = { cloud: boolean; internet: boolean; voice: boolean; memory: boolean; notify: boolean; shareResults: boolean }
export const remoteDefaults: RemoteFlags = { cloud: false, internet: false, voice: false, memory: false, notify: false, shareResults: false }
export type RemoteDevice = { id: string; label: string; channel: 'android' | 'telegram'; expires: number; flags: RemoteFlags }
export type RemoteView = {
  android: string | null; telegram: boolean; devices: RemoteDevice[];
  telegramStatus: 'disabled' | 'waiting' | 'polling' | 'error'
  candidate?: { user: number; chat: number; expires: number };
  whatsapp: 'disabled'
}
export type RemotePairing = { channel: 'android' | 'telegram'; label: string; conversation?: string; flags: RemoteFlags }
export type RemoteCommand = { action: 'pair'; password: string; pairing: RemotePairing } |
  { action: 'confirmTelegram'; password: string; user: number; chat: number } |
  { action: 'revoke'; password: string; id: string }
