import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readTerminalLogs } from './terminal-log'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'nioma-log-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('anonymizes references, ignores arbitrary fields and skips corrupt records', async () => {
  const data = { source: 'bash', code: 'MAVEN_NOT_FOUND', ts: 10, sessionId: 'private-session',
    shell: '/private/path', command: 'private-data', exitCode: 1, runId: 'private-run' }
  writeFileSync(join(dir, '2026-01-01.jsonl'), JSON.stringify(data))
  writeFileSync(join(dir, '2026-01-02.jsonl'), [
    'bad', JSON.stringify({ ...data, code: 'private-token' }), JSON.stringify({ ...data, ts: 20, shell: 'pwsh' }),
  ].join('\n'))
  const snapshot = await readTerminalLogs(dir)
  expect(snapshot.skipped).toBe(2)
  expect(snapshot.entries.map(entry => entry.ts)).toEqual([20, 10])
  expect(snapshot.entries[0]).toMatchObject({ reference: '会话 1', shell: 'pwsh', exitCode: 1 })
  expect(snapshot.entries[1]?.reference).toBe('会话 1')
  expect(JSON.stringify(snapshot)).not.toContain('private')
})

it('handles first use and limits history to the latest 500 entries', async () => {
  expect((await readTerminalLogs(join(dir, 'missing'))).entries).toEqual([])
  writeFileSync(join(dir, '2026-01-01.jsonl'), Array.from({ length: 501 }, (_, i) =>
    JSON.stringify({ source: 'shell_run', ts: i + 1, code: 'TIMEOUT' })).join('\n'))
  const snapshot = await readTerminalLogs(dir)
  expect(snapshot.entries).toHaveLength(500)
  expect(snapshot.entries.at(-1)?.ts).toBe(2)
  expect(snapshot.truncated).toBe(true)
})
