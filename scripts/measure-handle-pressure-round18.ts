/** H1–H10 资源占用实测（隔离临时目录，合成记录）。 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EncryptedSessionLogStorage } from '../apps/desktop/src/main/storage/prototype/encrypted-session-log-storage.ts'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider.ts'

const outPath = process.argv[process.argv.indexOf('--out') + 1]
function fdCount(): number {
  try {
    return readdirSync('/dev/fd').length
  } catch {
    return -1
  }
}
function lockCount(root: string): number {
  let n = 0
  try {
    for (const s of readdirSync(root)) {
      if (s.startsWith('.')) continue
      try {
        n += readdirSync(join(root, s)).filter((f) => f.endsWith('.lock')).length
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return n
}

const report: Record<string, unknown> = {
  runtime: { bun: (process.versions as { bun?: string }).bun ?? null, node: process.versions.node },
  cases: [],
}
for (const total of [100, 1000, 5000]) {
  const dir = mkdtempSync(join(tmpdir(), `nioma-handle-measure-${total}-`))
  const root = join(dir, 'sessions')
  const provider = new FileKeyProvider({
    dataDir: dir,
    keyring: new MockSystemKeyring('measure', randomBytes(32)),
  })
  const storage = new EncryptedSessionLogStorage({ rootDir: root, provider, syncMode: 'close', maxOpenWriteLogs: 8 })
  const baseFd = fdCount()
  let peakFd = baseFd
  let peakLocks = 0
  let peakOpenLogs = 0
  const writeStart = process.hrtime.bigint()
  for (let i = 0; i < total; i += 1) {
    storage.appendEvent(`s-${i}`, {
      type: 'turn/start',
      turnId: `t-${i}`,
      input: `合成会话 ${i}`,
      at: 1_700_000_000_000 + i,
    })
    if (i % 25 === 0) {
      peakFd = Math.max(peakFd, fdCount())
      peakLocks = Math.max(peakLocks, lockCount(root))
      peakOpenLogs = Math.max(peakOpenLogs, storage.getDiagnostics().openWriteLogs)
    }
  }
  const writeMs = Number(process.hrtime.bigint() - writeStart) / 1e6
  const diagAfterWrite = storage.getDiagnostics()
  const closed = storage.close()
  const readStorage = new EncryptedSessionLogStorage({ rootDir: root, provider, maxOpenWriteLogs: 8 })
  const readStart = process.hrtime.bigint()
  let available = 0
  for (let i = 0; i < total; i += 1) {
    const health = readStorage.getSessionHealth(`s-${i}`)
    if (health.state === 'available') available += 1
    if (i % 100 === 0) peakFd = Math.max(peakFd, fdCount())
  }
  const readMs = Number(process.hrtime.bigint() - readStart) / 1e6
  const readDiag = readStorage.getDiagnostics()
  readStorage.close()
  const row = {
    sessions: total,
    writeMs: Number(writeMs.toFixed(1)),
    readHealthMs: Number(readMs.toFixed(1)),
    available,
    peakFd,
    baselineFd: baseFd,
    peakFdDelta: peakFd - baseFd,
    peakOpenWriteLogs: peakOpenLogs,
    peakLocks: Math.max(peakLocks, lockCount(root)),
    evictions: diagAfterWrite.evictions,
    closedReleases: closed.released,
    closeErrors: closed.errors,
    finalLocks: lockCount(root),
    readPeakHandles: readDiag.peakReadHandles,
    heapUsedBytes: process.memoryUsage().heapUsed,
    rssBytes: process.memoryUsage().rss,
    releaseErrors: diagAfterWrite.releaseErrors.length + readDiag.releaseErrors.length,
  }
  ;(report.cases as unknown[]).push(row)
  report['last' + total] = row
  rmSync(dir, { recursive: true, force: true })
}
const text = JSON.stringify(report.cases, null, 2)
if (outPath) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(outPath, `${text}\n`)
}
process.stdout.write(`${text}\n`)
