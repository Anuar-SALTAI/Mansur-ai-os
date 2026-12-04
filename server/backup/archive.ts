import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { archiveId, type BackupManifest } from '../../shared/backup.ts'
import { BackupError } from './error.ts'
import { checkSpace, durable, maxDatabaseBytes, ordinaryFile } from './files.ts'
import { inspectSnapshot } from './sqlite.ts'

const magic = Buffer.from('MANSURB1')
const headerBytes = magic.length + 16 + 12
const tagBytes = 16
const maxManifest = 8192
function keyFor(passphrase: Uint8Array, salt: Uint8Array) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(passphrase, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 80 * 1024 * 1024 },
      (error, key) => { if (error) reject(error); else resolve(key) })
  })
}

async function hashFile(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

function manifestOf(value: unknown): BackupManifest {
  if (!value || typeof value !== 'object') throw new BackupError('bad_archive')
  const { id, version, appVersion, schemaVersion, createdAt, components } = value as BackupManifest
  if (version !== 1) throw new BackupError('incompatible')
  if (typeof id !== 'string' || !archiveId.test(id) || !Number.isSafeInteger(createdAt) || createdAt < 1 || createdAt > 8.64e15 ||
    !Number.isInteger(schemaVersion) || typeof appVersion !== 'string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(appVersion) ||
    !Array.isArray(components) || components.length !== 1 || !components[0]) throw new BackupError('bad_archive')
  const component = components[0]
  if (component.id !== 'sqlite') throw new BackupError('incompatible')
  if (!Number.isSafeInteger(component.bytes) || component.bytes < 512 || component.bytes > maxDatabaseBytes ||
    typeof component.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(component.sha256)) throw new BackupError('bad_archive')
  return { id, version, appVersion, schemaVersion, createdAt, components: [{ id: 'sqlite', bytes: component.bytes, sha256: component.sha256 }] }
}

export async function seal(path: string, sqlite: string, identity: Omit<BackupManifest, 'version' | 'components'>, phrase: Uint8Array, signal?: AbortSignal) {
  const bytes = (await ordinaryFile(sqlite)).size
  if (bytes > maxDatabaseBytes) throw new BackupError('space')
  const manifest = manifestOf({ version: 1, ...identity, components: [{ id: 'sqlite', bytes, sha256: await hashFile(sqlite, signal) }] })
  const content = Buffer.from(JSON.stringify(manifest))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(content.length)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const header = Buffer.concat([magic, salt, iv])
  const key = await keyFor(phrase, salt)
  try {
    signal?.throwIfAborted()
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagBytes })
    cipher.setAAD(header)
    async function* payload() {
      yield length
      yield content
      yield* createReadStream(sqlite, { signal })
    }
    await writeFile(path, header, { flag: 'wx', mode: 0o600 })
    await pipeline(Readable.from(payload()), cipher, createWriteStream(path, { flags: 'a' }), { signal })
    await appendFile(path, cipher.getAuthTag())
    await durable(path)
    return manifest
  } finally { key.fill(0) }
}

export async function unseal(path: string, stage: string, phrase: Uint8Array, signal?: AbortSignal) {
  const info = await ordinaryFile(path)
  if (info.size < headerBytes + tagBytes + 512 || info.size > maxDatabaseBytes + maxManifest + 64) throw new BackupError('bad_archive')
  await checkSpace(stage, info.size * 2)
  const source = await open(path, 'r')
  const payload = join(stage, 'payload.part')
  try {
    const handleInfo = await source.stat()
    if (handleInfo.size !== info.size || handleInfo.ino !== info.ino || handleInfo.dev !== info.dev) throw new BackupError('bad_archive')
    const header = Buffer.alloc(headerBytes)
    const tag = Buffer.alloc(tagBytes)
    if ((await source.read(header, 0, header.length, 0)).bytesRead !== header.length ||
      !header.subarray(0, magic.length).equals(magic) ||
      (await source.read(tag, 0, tag.length, info.size - tag.length)).bytesRead !== tag.length) throw new BackupError('bad_archive')
    const key = await keyFor(phrase, header.subarray(magic.length, magic.length + 16))
    try {
      signal?.throwIfAborted()
      const decoder = createDecipheriv('aes-256-gcm', key, header.subarray(-12), { authTagLength: tagBytes })
      decoder.setAAD(header)
      decoder.setAuthTag(tag)
      await pipeline(source.createReadStream({ start: headerBytes, end: info.size - tagBytes - 1, autoClose: false }), decoder,
        createWriteStream(payload, { flags: 'wx', mode: 0o600 }), { signal })
    } catch (error) {
      if (signal?.aborted || (error as NodeJS.ErrnoException).code === 'ENOSPC') throw error
      throw new BackupError('bad_archive')
    } finally { key.fill(0) }
  } finally { await source.close() }

  try {
    const handle = await open(payload, 'r')
    let manifest: BackupManifest
    let offset: number
    try {
      const length = Buffer.alloc(4)
      if ((await handle.read(length, 0, 4, 0)).bytesRead !== 4) throw new BackupError('bad_archive')
      const bytes = length.readUInt32BE()
      if (!bytes || bytes > maxManifest) throw new BackupError('bad_archive')
      const content = Buffer.alloc(bytes)
      if ((await handle.read(content, 0, bytes, 4)).bytesRead !== bytes) throw new BackupError('bad_archive')
      try { manifest = manifestOf(JSON.parse(content.toString('utf8'))) } catch (error) {
        if (error instanceof BackupError) throw error
        throw new BackupError('bad_archive')
      }
      offset = 4 + bytes
      if ((await handle.stat()).size !== offset + manifest.components[0].bytes) throw new BackupError('bad_archive')
    } finally { await handle.close() }
    const database = join(stage, 'mansur.sqlite')
    await pipeline(createReadStream(payload, { start: offset }), createWriteStream(database, { flags: 'wx', mode: 0o600 }), { signal })
    if (await hashFile(database, signal) !== manifest.components[0].sha256) throw new BackupError('bad_archive')
    await inspectSnapshot(database, manifest.schemaVersion, true, phrase)
    return manifest
  } finally { await rm(payload, { force: true }) }
}
