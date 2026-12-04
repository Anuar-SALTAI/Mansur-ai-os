import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, opendir, readFile, rename, rm, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import app from '../../package.json' with { type: 'json' }
import { archiveId, backupTargets, readBackupPolicy, validPassphrase, type ArchiveInfo, type BackupLocation,
  type BackupManifest, type BackupPolicy, type BackupProblem, type BackupReport, type BackupRequest, type BackupResponse,
  type BackupTarget } from '../../shared/backup.ts'
import { dataSchemaVersion } from '../memory.ts'
import { seal, unseal } from './archive.ts'
import { BackupError, backupProblem } from './error.ts'
import { checkSpace, contained, durable, durableDirectory, ordinaryFile, realDirectory, writeState } from './files.ts'
import { diskVersion, inspectSnapshot, markRestored, snapshot } from './sqlite.ts'

const initialPolicy: BackupPolicy = { automatic: false, retentionDays: 30, targets: ['local'] }
const dayMs = 86_400_000
const ticketLife = 10 * 60_000
const extension = '.mansurbak'
type Verified = ArchiveInfo & { verifiedAt: number; mtime: number; target: BackupTarget; folder: string }
type LocationIdentity = { path: string; device: string; inode: string }
type State = {
  policy: BackupPolicy; receipts: Verified[]; problems: BackupReport['problems'];
  identities: Partial<Record<BackupTarget, LocationIdentity>>; restoredAt?: number; restoreProblem?: BackupProblem
}
type Prepared = { ticket: string; stage: string; manifest: BackupManifest; expiresAt: number; phrase: Buffer }

async function exists(path: string) {
  try { await lstat(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function readLocalJSON(path: string): Promise<unknown> {
  if (!await exists(path)) return
  if ((await ordinaryFile(path)).size > 1024 * 1024) throw new BackupError('invalid')
  return JSON.parse(await readFile(path, 'utf8')) as unknown
}

function archiveInfo(manifest: BackupManifest, bytes: number, verifiedAt?: number): ArchiveInfo {
  return { id: manifest.id, createdAt: manifest.createdAt, appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion, bytes, verifiedAt }
}

export class BackupService {
  readonly root: string
  readonly #admin: string
  readonly #slots: string
  readonly #locations: Partial<Record<BackupTarget, string>>
  readonly #lock: DatabaseSync
  readonly #signal = new AbortController()
  readonly #now: () => number
  readonly #availableSpace: typeof checkSpace
  #database: string
  #state: State
  #phrase?: Buffer
  #job?: Promise<unknown>
  #prepared?: Prepared
  #confirmed = false
  #stopping = false
  #lastAttempt = -Infinity

  private constructor(root: string, locations: Partial<Record<BackupTarget, string>>, lock: DatabaseSync, state: State,
    database: string, now: () => number, availableSpace: typeof checkSpace) {
    this.root = root
    this.#admin = join(root, '.backup-control')
    this.#slots = join(root, '.backup-slots')
    this.#locations = locations
    this.#lock = lock
    this.#state = state
    this.#database = database
    this.#now = now
    this.#availableSpace = availableSpace
  }

  static async open(directory: string, selected: Partial<Record<Exclude<BackupTarget, 'local'>, string>> = {}, now = Date.now,
    availableSpace = checkSpace) {
    if (process.platform !== 'win32') process.umask(0o077)
    await mkdir(directory, { mode: 0o700, recursive: true })
    const root = await realDirectory(directory)
    const admin = join(root, '.backup-control')
    const slots = join(root, '.backup-slots')
    const local = join(root, 'backups')
    for (const path of [admin, slots, local]) {
      await mkdir(path, { recursive: true, mode: 0o700 })
      if (!contained(root, await realDirectory(path))) throw new BackupError('unavailable')
    }
    const lockPath = join(admin, 'coordinator.sqlite')
    if (await exists(lockPath)) await ordinaryFile(lockPath)
    const lock = new DatabaseSync(lockPath)
    try { lock.exec('BEGIN IMMEDIATE') } catch {
      lock.close()
      throw new BackupError('busy')
    }
    try {
      const config = await readLocalJSON(join(admin, 'state.json')) as Partial<State> | undefined
      const pointer = await readLocalJSON(join(admin, 'active.json')) as { slot?: unknown } | undefined
      let database = join(root, 'mansur.sqlite')
      if (pointer) {
        if (typeof pointer.slot !== 'string' || !archiveId.test(pointer.slot)) throw new BackupError('invalid')
        const active = await realDirectory(join(slots, pointer.slot))
        if (!contained(slots, active)) throw new BackupError('invalid')
        database = join(active, 'mansur.sqlite')
        await ordinaryFile(database)
      }
      const locations: Partial<Record<BackupTarget, string>> = { local }
      for (const key of ['secondary', 'offsite'] as const) {
        const path = selected[key]
        if (path) {
          if (!isAbsolute(path) || path.includes(String.fromCharCode(0)) || path.includes('*') || /^\\\\/u.test(path)) throw new BackupError('invalid')
          locations[key] = resolve(path)
        }
      }
      if (new Set(Object.values(locations)).size !== Object.keys(locations).length) throw new BackupError('invalid')
      const state: State = { policy: readBackupPolicy(config?.policy) ?? initialPolicy,
        receipts: Array.isArray(config?.receipts) ? config.receipts.slice(-1200) : [], problems: config?.problems ?? {},
        identities: config?.identities ?? {}, restoredAt: config?.restoredAt, restoreProblem: config?.restoreProblem }
      for await (const item of await opendir(admin)) {
        if (item.isDirectory() && /^stage-[a-z\d]{6}$/iu.test(item.name)) await rm(join(admin, item.name), { recursive: true, force: true })
      }
      return new BackupService(root, locations, lock, state, database, now, availableSpace)
    } catch (error) {
      lock.close()
      throw error
    }
  }

  get database() { return this.#database }
  get automatic() { return this.#state.policy.automatic }
  get unlocked() { return Boolean(this.#phrase) }

  async #save() { await writeState(join(this.#admin, 'state.json'), this.#state) }
  #stage() { return mkdtemp(join(this.#admin, 'stage-')) }
  #removeStage(path: string) { return rm(path, { recursive: true, force: true }) }

  async #operate<T>(action: () => Promise<T>): Promise<T> {
    if (this.#job || this.#stopping || this.#confirmed) throw new BackupError('busy')
    const current = action()
    this.#job = current
    try { return await current } finally { this.#job = undefined }
  }

  async #destination(target: BackupTarget, register = false) {
    const configured = this.#locations[target]
    if (!configured) throw new BackupError('unavailable')
    const folder = await realDirectory(configured)
    const overlaps = (first: string, second: string) => resolve(first) === resolve(second) || contained(first, second) || contained(second, first)
    if (target !== 'local') {
      if (overlaps(this.root, folder)) throw new BackupError('unavailable')
      const other = this.#locations[target === 'secondary' ? 'offsite' : 'secondary']
      const otherFolder = other ? await realDirectory(other).catch(() => undefined) : undefined
      if (otherFolder && overlaps(folder, otherFolder)) throw new BackupError('unavailable')
    }
    const info = await stat(folder, { bigint: true })
    const candidate = { path: folder, device: String(info.dev), inode: String(info.ino) }
    const expected = this.#state.identities[target]
    if (expected?.path === folder && (expected.device !== candidate.device || expected.inode !== candidate.inode)) throw new BackupError('unavailable')
    if (register && expected?.path !== folder) {
      this.#state.identities[target] = candidate
      await this.#save()
    }
    return folder
  }

  async #list(target: BackupTarget): Promise<BackupLocation> {
    const path = this.#locations[target]!
    try {
      const folder = await this.#destination(target)
      const [volume, base] = await Promise.all([stat(folder, { bigint: true }), stat(this.root, { bigint: true })])
      const archives: ArchiveInfo[] = []
      for await (const item of await opendir(folder)) {
        const id = item.name.slice(0, -extension.length)
        if (!item.isFile() || !item.name.endsWith(extension) || !archiveId.test(id)) continue
        try {
          const info = await ordinaryFile(join(folder, item.name))
          const verified = this.#state.receipts.find((row) => row.target === target && row.folder === folder &&
            row.id === id && row.bytes === info.size && row.mtime === info.mtimeMs)
          archives.push(verified ? { id, createdAt: verified.createdAt, schemaVersion: verified.schemaVersion,
            appVersion: verified.appVersion, bytes: verified.bytes, verifiedAt: verified.verifiedAt } :
            { id, bytes: info.size, createdAt: 0, appVersion: '', schemaVersion: 0 })
        } catch { /* A sync client can remove a file while listing. */ }
      }
      archives.sort((a, b) => b.createdAt - a.createdAt)
      return { id: target, path, available: true, separateVolume: !volume.dev || !base.dev ? null : volume.dev !== base.dev,
        archives: archives.slice(0, 100) }
    } catch {
      return { id: target, path, available: false, separateVolume: null, archives: [] }
    }
  }

  async report(): Promise<BackupReport> {
    const locations = await Promise.all(backupTargets.filter((key) => this.#locations[key]).map((key) => this.#list(key)))
    const { policy, problems, restoredAt, restoreProblem } = this.#state
    const now = this.#now()
    const today = new Date(now).toISOString().slice(0, 10)
    const missed = policy.automatic ? policy.targets.filter((key) => !locations.find((place) => place.id === key)?.archives.some(
      ({ createdAt, verifiedAt }) => Boolean(verifiedAt) && new Date(createdAt).toISOString().slice(0, 10) === today)) : []
    return { policy, unlocked: this.unlocked, busy: Boolean(this.#job) || this.#confirmed,
      missed, locations, problems: { ...problems }, restoredAt, restoreProblem }
  }

  unlock(value: string) {
    if (!validPassphrase(value)) throw new BackupError('invalid')
    this.#phrase?.fill(0)
    this.#phrase = Buffer.from(value, 'utf8')
    this.#lastAttempt = -Infinity
  }

  async #remember(target: BackupTarget, folder: string, id: string, manifest: BackupManifest) {
    const info = await ordinaryFile(join(folder, id + extension))
    const result = { ...archiveInfo(manifest, info.size, this.#now()), mtime: info.mtimeMs, folder, target }
    this.#state.receipts = [...this.#state.receipts.filter((row) => row.id !== id || row.target !== target || row.folder !== folder),
      result as Verified].slice(-1200)
    await this.#save()
    return archiveInfo(manifest, info.size, this.#now())
  }

  async #rotate(target: BackupTarget, folder: string, newest: string, createdAt: number) {
    const limit = this.#now() - this.#state.policy.retentionDays * dayMs
    for (const entry of this.#state.receipts) {
      if (entry.target !== target || entry.folder !== folder || entry.id === newest || entry.createdAt >= createdAt ||
          entry.createdAt >= limit || !archiveId.test(entry.id)) continue
      const path = join(folder, entry.id + extension)
      try {
        const info = await ordinaryFile(path)
        if (info.size === entry.bytes && info.mtimeMs === entry.mtime) await rm(path)
      } catch { /* Leave missing or changed archives untouched. */ }
    }
  }

  async #make(targets: BackupTarget[], phrase: Buffer, rotate = true): Promise<BackupReport['problems']> {
    const problems: BackupReport['problems'] = {}
    const stage = await this.#stage()
    const file = join(stage, 'mansur.sqlite')
    const id = randomUUID()
    const signal = this.#signal.signal
    try {
      const schemaVersion = await snapshot(this.#database, file, phrase, signal)
      const bytes = (await ordinaryFile(file)).size
      for (const target of targets) {
        let temporary: string | undefined
        let verifyDir: string | undefined
        try {
          signal.throwIfAborted()
          const folder = await this.#destination(target, true)
          await this.#availableSpace(folder, bytes + 8192)
          temporary = join(folder, '.' + id + '.partial')
          const manifest = await seal(temporary, file, { id, appVersion: app.version, schemaVersion, createdAt: this.#now() }, phrase, signal)
          verifyDir = await this.#stage()
          await unseal(temporary, verifyDir, phrase, signal)
          signal.throwIfAborted()
          await this.#destination(target)
          await rename(temporary, join(folder, id + extension))
          temporary = undefined
          await durableDirectory(folder)
          await this.#remember(target, folder, id, manifest)
          delete this.#state.problems[target]
          if (rotate) await this.#rotate(target, folder, id, manifest.createdAt)
        } catch (error) {
          problems[target] = backupProblem(error)
          this.#state.problems[target] = problems[target]
        } finally {
          if (verifyDir) await this.#removeStage(verifyDir)
          if (temporary) await rm(temporary, { force: true }).catch(() => {})
        }
      }
    } catch (error) {
      for (const target of targets) problems[target] = this.#state.problems[target] = backupProblem(error)
    } finally {
      await this.#removeStage(stage)
      await this.#save()
    }
    return problems
  }

  async prepareMigration() {
    const before = await diskVersion(this.#database)
    if (!before || before >= dataSchemaVersion) return false
    if (!this.#phrase) throw new BackupError('locked')
    const problems = await this.#operate(() => this.#make(['local'], this.#phrase!, false))
    if (problems.local) throw new BackupError(problems.local)
    return true
  }

  async tick() {
    if (this.#job || this.#confirmed || this.#stopping) return
    await this.#operate(async () => {
      await this.#expirePrepared()
      if (!this.#state.policy.automatic || !this.#phrase || this.#now() - this.#lastAttempt < 5 * 60_000) return
      this.#lastAttempt = this.#now()
      const { missed } = await this.report()
      if (missed.length) await this.#make(missed, this.#phrase!)
    })
  }

  async #expirePrepared() {
    if (this.#prepared && (this.#prepared.expiresAt < this.#now() || this.#stopping)) await this.#clearPrepared()
  }

  async #clearPrepared() {
    const prepared = this.#prepared
    this.#prepared = undefined
    if (!prepared) return
    prepared.phrase.fill(0)
    await this.#removeStage(prepared.stage)
  }

  async #verify(target: BackupTarget, id: string, passphrase: string, prepare: boolean): Promise<BackupResponse> {
    if (!archiveId.test(id)) throw new BackupError('invalid')
    const folder = await this.#destination(target)
    const stage = await this.#stage()
    const phrase = Buffer.from(passphrase, 'utf8')
    let retained = false
    try {
      const manifest = await unseal(join(folder, id + extension), stage, phrase, this.#signal.signal)
      if (id !== manifest.id) throw new BackupError('bad_archive')
      const archive = await this.#remember(target, folder, id, manifest)
      if (!prepare) return { archive }
      await this.#clearPrepared()
      const ticket = randomUUID()
      const expiresAt = this.#now() + ticketLife
      this.#prepared = { ticket, stage, phrase, manifest, expiresAt }
      retained = true
      return { ticket, manifest, expiresAt }
    } finally {
      if (!retained) {
        phrase.fill(0)
        await this.#removeStage(stage)
      }
    }
  }

  async call(request: BackupRequest): Promise<BackupResponse> {
    if (request.action === 'report') return { report: await this.report() }
    const result = await this.#operate(async (): Promise<BackupResponse | undefined> => {
      await this.#expirePrepared()
      switch (request.action) {
        case 'unlock':
          this.unlock(request.passphrase)
          break
        case 'lock':
          this.#phrase?.fill(0)
          this.#phrase = undefined
          await this.#clearPrepared()
          break
        case 'policy':
          if (request.policy.targets.some((key) => !this.#locations[key])) throw new BackupError('unavailable')
          this.#state.policy = request.policy
          this.#lastAttempt = -Infinity
          await this.#save()
          break
        case 'create': {
          if (!this.#phrase) throw new BackupError('locked')
          await this.#make(request.targets, this.#phrase)
          break
        }
        case 'verify':
        case 'prepare':
          return this.#verify(request.target, request.id, request.passphrase, request.action === 'prepare')
        case 'restore':
          if (!this.#prepared || this.#prepared.ticket !== request.ticket || request.confirmed !== true) throw new BackupError('invalid')
          this.#confirmed = true
          return { restartRequired: true }
      }
    })
    return result ?? { report: await this.report() }
  }

  async installConfirmed() {
    const prepared = this.#prepared
    if (!this.#confirmed || !prepared || this.#job || this.#stopping) throw new BackupError('invalid')
    try {
      if (prepared.expiresAt < this.#now()) throw new BackupError('invalid')
      // Existing data are never overwritten. A healthy database also gets a
      // verified encrypted safety copy before the active slot is switched.
      let present: number | null = null
      try { present = await diskVersion(this.#database) } catch (error) {
        if (backupProblem(error) !== 'integrity') throw error
      }
      if (present) {
        let healthy = true
        try { await inspectSnapshot(this.#database, present, false) } catch (error) {
          if (backupProblem(error) !== 'integrity') throw error
          healthy = false
        }
        if (healthy) {
          const errors = await this.#make(['local'], prepared.phrase, false)
          if (errors.local) throw new BackupError(errors.local)
        }
      }
      const staged = join(prepared.stage, 'mansur.sqlite')
      await inspectSnapshot(staged, prepared.manifest.schemaVersion)
      markRestored(staged, prepared.manifest.createdAt)
      await inspectSnapshot(staged, dataSchemaVersion, false)
      await durable(staged)
      const slot = randomUUID()
      const destination = join(this.#slots, slot)
      await rename(prepared.stage, destination)
      await durableDirectory(this.#slots)
      await writeState(join(this.#admin, 'active.json'), { slot })
      this.#database = join(destination, 'mansur.sqlite')
      this.#state.restoredAt = this.#now()
      delete this.#state.restoreProblem
      await this.#save()
    } catch (error) {
      this.#state.restoreProblem = backupProblem(error)
      await this.#save()
      throw error
    } finally {
      this.#confirmed = false
      await this.#clearPrepared()
    }
  }

  async close() {
    this.#stopping = true
    this.#signal.abort()
    try {
      await this.#job?.catch(() => {})
      await this.#expirePrepared()
    } finally {
      this.#phrase?.fill(0)
      this.#phrase = undefined
      this.#lock.close()
    }
  }
}
