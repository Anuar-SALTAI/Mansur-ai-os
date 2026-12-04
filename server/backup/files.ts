import { randomUUID } from 'node:crypto'
import { lstat, open, realpath, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { BackupError } from './error.ts'

export const maxDatabaseBytes = 512 * 1024 * 1024
const spareBytes = 16 * 1024 * 1024

export function contained(root: string, file: string) {
  const path = relative(root, file)
  return path !== '' && path !== '..' && !/^\.\.[\\/]/u.test(path) && !isAbsolute(path)
}

export async function ordinaryFile(path: string) {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new BackupError('unavailable')
  return info
}

export async function realDirectory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new BackupError('unavailable')
  return realpath(path)
}

export async function checkSpace(path: string, required: number) {
  const stats = await statfs(path, { bigint: true })
  if (stats.bsize <= 0n || stats.bavail * stats.bsize < BigInt(required + spareBytes)) throw new BackupError('space')
}

export async function durable(path: string) {
  const handle = await open(path, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

export async function durableDirectory(path: string) {
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

export async function writeState(path: string, value: unknown) {
  const temporary = resolve(dirname(path), '.state-' + randomUUID())
  await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
  try {
    await durable(temporary)
    await rename(temporary, path)
    await durableDirectory(dirname(path))
  } finally { await rm(temporary, { force: true }) }
}
