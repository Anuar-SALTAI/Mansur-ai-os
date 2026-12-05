import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { RemoteDevice, RemoteFlags } from '../../shared/remote.ts'

export const remoteMigration = `
  CREATE TABLE remote_devices (id TEXT PRIMARY KEY, channel TEXT NOT NULL, label TEXT NOT NULL,
    expires INTEGER NOT NULL, flags TEXT NOT NULL, digest TEXT UNIQUE, telegram_user INTEGER, telegram_chat INTEGER, conversation TEXT);
  CREATE UNIQUE INDEX remote_telegram_owner ON remote_devices(channel) WHERE channel='telegram';
  CREATE TABLE remote_updates (update_id INTEGER PRIMARY KEY, seen_at INTEGER NOT NULL);
  CREATE TABLE remote_poll (singleton INTEGER PRIMARY KEY CHECK(singleton=1), update_id INTEGER NOT NULL, seen_at INTEGER NOT NULL);
  CREATE TABLE remote_deliveries (device_id TEXT NOT NULL, notice INTEGER NOT NULL, PRIMARY KEY(device_id,notice));
`

type StoredDevice = RemoteDevice & { user: number | null; chat: number | null; conversation: string | null }
type DeviceRow = Omit<StoredDevice, 'flags'> & { flags: string }
const record = 'id,channel,label,expires,flags,telegram_user AS user,telegram_chat AS chat,conversation'
const parse = (row: DeviceRow | undefined): StoredDevice | undefined =>
  row && { ...row, flags: JSON.parse(row.flags) as RemoteFlags }

export class RemoteStore {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) { this.#db = db }

  devices(now: number): RemoteDevice[] {
    return (this.#db.prepare(`SELECT ${record} FROM remote_devices WHERE expires>? ORDER BY rowid DESC LIMIT 12`).all(now) as DeviceRow[])
      .map(({ id, channel, label, expires, flags }) => ({ id, channel, label, expires, flags: JSON.parse(flags) as RemoteFlags }))
  }

  add(device: Omit<RemoteDevice, 'id'>, now: number, auth: { digest: string } | { user: number; chat: number; conversation: string }) {
    this.#db.prepare('DELETE FROM remote_devices WHERE expires<=?').run(now)
    if (device.channel === 'telegram') this.#db.exec("DELETE FROM remote_devices WHERE channel='telegram'")
    const id = randomUUID()
    this.#db.prepare('INSERT INTO remote_devices VALUES (?,?,?,?,?,?,?,?,?)').run(id, device.channel, device.label, device.expires,
      JSON.stringify(device.flags), 'digest' in auth ? auth.digest : null, 'user' in auth ? auth.user : null,
      'chat' in auth ? auth.chat : null, 'conversation' in auth ? auth.conversation : null)
    return id
  }

  device(id: string, now: number) {
    return parse(this.#db.prepare(`SELECT ${record} FROM remote_devices WHERE id=? AND expires>?`).get(id, now) as DeviceRow | undefined)
  }

  android(digest: string, now: number) {
    return parse(this.#db.prepare(`SELECT ${record} FROM remote_devices WHERE digest=? AND channel='android' AND expires>?`)
      .get(digest, now) as DeviceRow | undefined)
  }

  telegram(now: number) {
    return parse(this.#db.prepare(`SELECT ${record} FROM remote_devices WHERE channel='telegram' AND expires>?`)
      .get(now) as DeviceRow | undefined)
  }

  revoke(id: string) { return this.#db.prepare('DELETE FROM remote_devices WHERE id=?').run(id).changes > 0 }

  offset(now: number) {
    const row = this.#db.prepare('SELECT update_id,seen_at FROM remote_poll WHERE singleton=1').get() as
      { update_id: number; seen_at: number } | undefined
    return row && now - row.seen_at < 6 * 86_400_000 ? row.update_id + 1 : undefined
  }

  claimUpdate(id: number, now: number) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.#db.prepare('DELETE FROM remote_updates WHERE seen_at<?').run(now - 8 * 86_400_000)
      const fresh = Boolean(this.#db.prepare('INSERT OR IGNORE INTO remote_updates VALUES (?,?)').run(id, now).changes)
      const offset = this.offset(now)
      if (fresh && (offset === undefined || id >= offset)) this.#db.prepare('INSERT OR REPLACE INTO remote_poll VALUES (1,?,?)').run(id, now)
      this.#db.exec('COMMIT')
      return fresh && (offset === undefined || id >= offset)
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  noticeSequence() { return Number(this.#db.prepare('SELECT max(id) AS id FROM autonomy_notices').get()?.id ?? 0) }

  notices(after: number, device: string) {
    return this.#db.prepare(`SELECT id, kind FROM autonomy_notices
      WHERE id>? AND NOT EXISTS(SELECT 1 FROM remote_deliveries d WHERE d.device_id=? AND d.notice=autonomy_notices.id)
      ORDER BY id LIMIT 10`).all(after, device) as { id: number; kind: string }[]
  }

  claimNotice(device: string, id: number) {
    return Boolean(this.#db.prepare('INSERT OR IGNORE INTO remote_deliveries VALUES (?,?)').run(device, id).changes)
  }

  telegramNoticeFloor(device: string) {
    return Number(this.#db.prepare('SELECT max(notice) AS id FROM remote_deliveries WHERE device_id=?').get(device)?.id ?? 0)
  }
}

export function stripRemoteTrust(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='remote_devices'").get()) return
  db.exec('DELETE FROM remote_devices; DELETE FROM remote_deliveries; DELETE FROM remote_updates; DELETE FROM remote_poll;')
}
