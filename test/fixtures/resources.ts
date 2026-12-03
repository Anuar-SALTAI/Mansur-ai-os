import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Memory } from '../../server/memory.ts'

export function tempDirectory(prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  return {
    path,
    [Symbol.dispose]() { rmSync(path, { recursive: true, force: true }) },
  }
}

export class TestMemory extends Memory {
  [Symbol.dispose]() { this.close() }
}

export async function closeTestServer(server: Server) {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}
