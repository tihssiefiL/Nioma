/** 在不同运行时（Bun / Node / Electron 内置 Node）直接加载并执行存储生产模块的最小探针。 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EncryptedAppendLog } from '../apps/desktop/src/main/storage/prototype/encrypted-append-store.ts'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider.ts'

const dir = mkdtempSync(join(tmpdir(), 'nioma-runtime-probe-'))
const out: Record<string, unknown> = {
  node: process.versions.node,
  bun: (process.versions as { bun?: string }).bun ?? null,
  electron: (process.versions as { electron?: string }).electron ?? null,
  platform: process.platform,
  arch: process.arch,
}
try {
  const provider = new FileKeyProvider({
    dataDir: dir,
    keyring: new MockSystemKeyring('probe', randomBytes(32)),
  })
  const filePath = join(dir, 'events.append.enc')
  const log = EncryptedAppendLog.open({ filePath, sessionId: 'probe', provider })
  log.append({ hello: '中文探针', n: 1 })
  log.append({ hello: '中文探针', n: 2 })
  log.close()
  const reader = EncryptedAppendLog.open({
    filePath,
    sessionId: 'probe',
    provider,
    access: 'read',
  })
  out.ok = true
  out.recordCount = reader.info.recordCount
  out.record1 = reader.readRecord(1)
  reader.close()
} catch (error) {
  out.ok = false
  out.error = error instanceof Error ? error.message : String(error)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
process.stdout.write(`${JSON.stringify(out)}\n`)
