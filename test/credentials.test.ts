import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { readOpenAIKey } from '../server/credentials.ts'

test('credentials accept a single bounded pipe value and reject terminal or multiline input', async () => {
  const fixture = 'synthetic-not-a-real-key'
  assert.equal(await readOpenAIKey(Readable.from([fixture, '\r\n'])), fixture)
  await assert.rejects(readOpenAIKey(Object.assign(Readable.from([fixture]), { isTTY: true })),
    { message: 'missing_credential_pipe' })
  for (const value of ['', `first-line\n${fixture}`, 'x'.repeat(1025)]) {
    await assert.rejects(readOpenAIKey(Readable.from([value])), { message: 'invalid_credential' })
  }
})
