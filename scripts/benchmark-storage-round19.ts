/**
 * 第十九轮新增业务接入基准（隔离临时目录 + 合成数据）：
 * A 明文 vs C 加密：长期记忆读写/加载、文件变更备份与撤销、搜索加密来源索引与查询。
 * 纯存储基准，不含 Electron UI 开销；不读取真实用户数据。
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store.ts'
import { ChangeCollector } from '../apps/desktop/src/main/services/granted-write-tools.ts'
import { RevertService } from '../apps/desktop/src/main/services/revert-service.ts'
import { SessionLog } from '../apps/desktop/src/main/services/session-log.ts'
import { SearchIndexEngine } from '../apps/desktop/src/main/services/search-index/engine.ts'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment.ts'
import { createEncryptedMemoryPersistence } from '../apps/desktop/src/main/storage/memory-encryption.ts'
import { createPlaintextChangeBackupStore, createEncryptedChangeBackupStore } from '../apps/desktop/src/main/storage/change-backup.ts'
import { EncryptedSessionLogStorage } from '../apps/desktop/src/main/storage/prototype/encrypted-session-log-storage.ts'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider.ts'
import { TEST_KEY, TEST_KEY_ID } from '../apps/desktop/src/main/services/search-index/test-fixtures.ts'

interface Stat { samples: number; median: number; min: number; max: number }
function stat(samples: number[]): Stat {
  const s = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  const med = s.length % 2 === 0 ? ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2 : (s[mid] ?? 0)
  const r = (n: number) => Number(n.toFixed(3))
  return { samples: s.length, median: r(med), min: r(s[0] ?? 0), max: r(s[s.length - 1] ?? 0) }
}
function measure(fn: () => void, reps = 3): Stat {
  const samples: number[] = []
  for (let i = 0; i < reps; i += 1) {
    const t = process.hrtime.bigint()
    fn()
    samples.push(Number(process.hrtime.bigint() - t) / 1e6)
  }
  return stat(samples)
}

const root = mkdtempSync(join(tmpdir(), 'nioma-bench-r19-'))
const report: Record<string, unknown> = { generatedAt: new Date().toISOString(), platform: process.platform, arch: process.arch }
try {
  // 1) 长期记忆：100 次写入、1000 条加载、列表过滤
  const plainMemory = new MemoryStore(join(root, 'plain-memory.json'))
  const encRoot = join(root, 'enc')
  const keyring = new MockSystemKeyring('bench-r19', randomBytes(32))
  const provider = new FileKeyProvider({ dataDir: join(encRoot, 'keys'), keyring, namespace: 'bench' })
  const bundle = createEncryptedExperimentStorage({ rootDir: encRoot, provider })
  bundle.getStateSummary()
  const encMemory = new MemoryStore(join(root, 'unused-memory.json'), {
    persistence: createEncryptedMemoryPersistence({ rootDir: encRoot, provider }),
  })
  const writeMemory = (store: MemoryStore): void => {
    for (let i = 0; i < 100; i += 1) {
      store.add({ text: `合成长期记忆条目 ${i} BENCH_MEM`, source: 'user', projectId: i % 2 ? 'p1' : undefined })
    }
  }
  const memPlainWrite = measure(() => {
    rmSync(join(root, 'plain-memory.json'), { force: true })
    writeMemory(plainMemory)
  }, 1)
  // 重新构造使明文从 0 加载
  const plainMemLoad = measure(() => {
    const s = new MemoryStore(join(root, 'plain-memory.json'))
    s.list()
  }, 5)
  const encMemWrite = measure(() => writeMemory(encMemory), 1)
  const encMemLoad = measure(() => {
    const s = new MemoryStore(join(root, 'unused-memory2.json'), {
      persistence: createEncryptedMemoryPersistence({ rootDir: encRoot, provider }),
    })
    s.list()
  }, 5)
  report.memory = {
    plaintext: { write100Ms: memPlainWrite, load1000Ms: plainMemLoad },
    encrypted: { write100Ms: encMemWrite, load1000Ms: encMemLoad },
  }

  // 2) 文件变更备份 + Diff/撤销（约 300KB 代码文件）
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  const lines = Array.from({ length: 12000 }, (_, i) => `export const line${i} = ${i}`)
  const before = `${lines.join('\n')}\n`
  lines[6000] = 'export const line6000 = "bench changed"'
  const after = `${lines.join('\n')}\n`
  const measureFileFlow = (
    store: ReturnType<typeof createPlaintextChangeBackupStore>,
    backupDir: string,
    label: string,
  ): Record<string, unknown> => {
    const target = join(project, `file-${label}.ts`)
    const log = new SessionLog(join(root, `sessions-${label}`))
    const revert = new RevertService(log, undefined, { backupStore: store })
    const runs: number[] = []
    const previews: number[] = []
    const reverts: number[] = []
    for (let i = 0; i < 3; i += 1) {
      const turnId = `t-${i}`
      const runId = `r-${i}`
      writeFileSync(target, before, 'utf8')
      const collector = new ChangeCollector(join(backupDir, runId), { sessionId: 's1', runId }, { backupStore: store })
      const t = process.hrtime.bigint()
      collector.prepareWrite(target, before, after)
      writeFileSync(target, after, 'utf8')
      collector.commitWrite(target)
      runs.push(Number(process.hrtime.bigint() - t) / 1e6)
      const changes = collector.finalize()
      log.appendTurnStart('s1', turnId, '编辑')
      log.appendTurnEnd('s1', { id: turnId, text: '完成', status: 'done', changes })
      const grants = [{ root: project, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }]
      let pt = process.hrtime.bigint()
      revert.preview('s1', turnId, target, grants)
      previews.push(Number(process.hrtime.bigint() - pt) / 1e6)
      pt = process.hrtime.bigint()
      revert.revert('s1', turnId, target, grants)
      reverts.push(Number(process.hrtime.bigint() - pt) / 1e6)
      if (readFileSync(target, 'utf8') !== before) throw new Error('bench revert mismatch')
    }
    return {
      changeWithBackupMs: stat(runs),
      previewDiffMs: stat(previews),
      revertMs: stat(reverts),
    }
  }
  const plainStore = createPlaintextChangeBackupStore()
  const encBackupStore = createEncryptedChangeBackupStore({
    rootDir: encRoot,
    configDir: root,
    provider,
  })
  report.fileBackup = {
    plaintext: measureFileFlow(plainStore, join(root, 'backups-plain'), 'plain'),
    encrypted: measureFileFlow(encBackupStore, join(root, 'backups'), 'enc'),
  }

  // 3) 搜索：加密来源 vs 明文来源（300 轮会话首次建索引与查询）
  const buildSearchBench = (encrypted: boolean): Record<string, unknown> => {
    const dir = join(root, encrypted ? 'search-enc' : 'search-plain')
    mkdirSync(dir, { recursive: true })
    const sessionsDir = join(dir, 'sessions')
    const log = new SessionLog(sessionsDir, encrypted ? undefined : undefined)
    // 数据准备不计入耗时
    const seedLog = encrypted
      ? new SessionLog(
          sessionsDir,
          new EncryptedSessionLogStorage({ rootDir: sessionsDir, provider, purpose: 'session-events' }),
        )
      : log
    for (let i = 0; i < 300; i += 1) {
      seedLog.appendTurnStart('s1', `t-${i}`, `合成搜索问题 ${i} ${i % 30 === 0 ? 'BENCH_NEEDLE 中文搜索' : '普通文本'}`)
      seedLog.appendTurnEnd('s1', { id: `t-${i}`, text: `合成回答 ${i} 代码片段 const x=${i}`, status: 'done', changes: [] })
    }
    seedLog.closeStorage()
    const dbPath = join(dir, 'index.db')
    const sessionSource = encrypted
      ? new EncryptedSessionLogStorage({ rootDir: sessionsDir, provider, purpose: 'session-events' }).createSearchSessionSource()
      : undefined
    const descriptors = [{ id: 's1', title: 's', projectId: 'p', mode: 'agent' as const }]
    const indexMs = measure(() => {
      const engine = new SearchIndexEngine({
        dbPath,
        sessionsDir,
        ledgerPath: join(dir, 'ledger.jsonl'),
        key: TEST_KEY,
        keyId: TEST_KEY_ID,
        ...(sessionSource ? { sessionSource } : {}),
      })
      const t = process.hrtime.bigint()
      engine.syncSessions(['s1'])
      let guard = 0
      while (engine.processPendingBatch()) {
        guard += 1
        if (guard > 1000) break
      }
      const ms = Number(process.hrtime.bigint() - t) / 1e6
      const queryMs = measure(() => {
        const result = engine.query({ query: 'BENCH_NEEDLE', options: {}, sessions: descriptors })
        if (result.hits.length === 0) throw new Error('bench search miss')
      }, 5)
      engine.close()
      // 把实测主值放入闭包外
      ;(buildSearchBench as unknown as { last?: { indexMs: number; queryMs: Stat } }).last = {
        indexMs: ms,
        queryMs,
      }
    }, 1)
    const last = (buildSearchBench as unknown as { last?: { indexMs: number; queryMs: Stat } }).last!
    return { indexMs: Number(last.indexMs.toFixed(3)), queryMs: last.queryMs, totalWrapperMs: indexMs }
  }
  report.search = {
    plaintext: buildSearchBench(false),
    encrypted: buildSearchBench(true),
  }
  bundle.storage.close()
} finally {
  rmSync(root, { recursive: true, force: true })
}
const outIndex = process.argv.indexOf('--out')
if (outIndex >= 0 && process.argv[outIndex + 1]) {
  const { writeFileSync: write } = await import('node:fs')
  write(process.argv[outIndex + 1]!, `${JSON.stringify(report, null, 2)}\n`)
}
console.log(JSON.stringify(report, null, 2))
