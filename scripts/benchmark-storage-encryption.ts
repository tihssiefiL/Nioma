/**
 * M9 数据安全第一阶段：存储加密性能评测（隔离合成数据）。
 *
 * 运行：
 *   bun run scripts/benchmark-storage-encryption.ts --out <result.json>
 *
 * 对比对象（同一机器、同一进程、同一数据集）：
 * - 文件层：现有明文存储格式（JSON/JSONL 文件） vs 隔离加密原型
 *   （EncryptedStore：AES-256-GCM 信封 + 逐条 JSONL 加密 + safeStorage 包装密钥模拟）。
 * - 数据库层：明文 SQLite（node:sqlite） vs 加密 SQLite（better-sqlite3-multiple-ciphers，
 *   SQLCipher 兼容模式 + FTS5 trigram），覆盖打开、批量/单条写入、列表、分页、
 *   全文检索、关键字查询、体积与临时文件。
 * - 迁移 / 备份 / 恢复耗时：加密原型在合成数据上的实际耗时。
 *
 * 说明与限制：
 * - 只使用系统临时目录中的合成数据，不读取任何真实用户数据。
 * - 不清理操作系统页缓存：「冷」指当前进程首次调用，「暖」为多次采样。
 * - 原型尚未接入桌面产品链路，应用启动至可交互时间不在本评测范围（标记 unavailable）。
 * - 运行时为 Bun 直接执行；数据库驱动加载同一份原生模块，与第 13–15 轮的产品链路
 *   测量口径不同，不用于宣称整个应用性能。
 */
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createEncryptedBackup,
  EncryptedStore,
  FileKeyProvider,
  MockSystemKeyring,
  restoreEncryptedBackup,
  StorageMigrator,
  writeSyntheticLegacyStorage,
  type StorageSummary,
} from '../apps/desktop/src/main/storage/prototype/index'

interface Args {
  out: string | null
  reps: number
  datasets: string[]
}

function parseArgs(argv: string[]): Args {
  const args: Args = { out: null, reps: 3, datasets: ['D1', 'D2', 'D3', 'D4', 'D5'] }
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i]
    if (value === '--out') args.out = argv[++i] ?? null
    else if (value === '--reps') args.reps = Math.max(1, Number(argv[++i] ?? '3'))
    else if (value === '--datasets') {
      args.datasets = (argv[++i] ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    }
  }
  return args
}

interface Sample {
  ms: number
  cpuMs: number
  heapDeltaBytes: number
}

interface Stat {
  median: number
  min: number
  max: number
  samples: number
}

function timed(fn: () => void): Sample {
  const cpuStart = process.cpuUsage()
  const heapStart = process.memoryUsage().heapUsed
  const start = process.hrtime.bigint()
  fn()
  const ms = Number(process.hrtime.bigint() - start) / 1e6
  const cpu = process.cpuUsage(cpuStart)
  const heapDeltaBytes = process.memoryUsage().heapUsed - heapStart
  return { ms, cpuMs: (cpu.user + cpu.system) / 1000, heapDeltaBytes }
}

function statOf(samples: Sample[]): Stat {
  const sorted = samples.map((sample) => sample.ms).sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median =
    sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0)
  return {
    median: Number(median.toFixed(3)),
    min: Number((sorted[0] ?? 0).toFixed(3)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
    samples: samples.length,
  }
}

function measure(reps: number, fn: () => void): { cold: Stat; warm: Stat; cpuMedianMs: number } {
  const first = timed(fn)
  const warm: Sample[] = []
  for (let i = 0; i < reps; i += 1) warm.push(timed(fn))
  const all = [first, ...warm].sort((a, b) => a.cpuMs - b.cpuMs)
  return {
    cold: statOf([first]),
    warm: statOf(warm),
    cpuMedianMs: Number((all[Math.floor(all.length / 2)]?.cpuMs ?? 0).toFixed(3)),
  }
}

const DATASETS: Record<string, { spec: Parameters<typeof writeSyntheticLegacyStorage>[1]; reps: number }> = {
  D1: { spec: { sessions: 100, messagesPerSession: 100, toolRecordsPerSession: 2, richEvery: 25, seed: 11 }, reps: 3 },
  D2: { spec: { sessions: 1000, messagesPerSession: 100, toolRecordsPerSession: 1, richEvery: 200, seed: 22 }, reps: 2 },
  D3: { spec: { sessions: 200, messagesPerSession: 50, toolRecordsPerSession: 3, richEvery: 5, seed: 33 }, reps: 2 },
  D4: { spec: { sessions: 30, messagesPerSession: 60, toolRecordsPerSession: 6, richEvery: 2, seed: 44 }, reps: 3 },
  D5: { spec: { sessions: 20, messagesPerSession: 20, toolRecordsPerSession: 4, richEvery: 6, seed: 55 }, reps: 3 },
}

function listSessionEventFiles(dir: string): string[] {
  const sessionsDir = join(dir, 'sessions')
  if (!existsSync(sessionsDir)) return []
  return readdirSync(sessionsDir)
    .sort()
    .map((sessionId) => join(sessionsDir, sessionId, 'events.jsonl'))
    .filter((path) => existsSync(path))
}

function parseEventsFile(path: string): Array<{ type?: string; text?: string; seq?: number }> {
  const text = readFileSync(path, 'utf8')
  const rows: Array<{ type?: string; text?: string; seq?: number }> = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      rows.push(JSON.parse(line) as { type?: string; text?: string; seq?: number })
    } catch {
      /* 合成数据无损坏行 */
    }
  }
  return rows
}

async function loadSqliteDriver(): Promise<{
  plain: new (path: string) => SqliteDb
  encrypted: new (path: string) => SqliteDb
}> {
  const { DatabaseSync } = await import('node:sqlite')
  const mod = (await import(
    `${process.cwd()}/apps/desktop/node_modules/better-sqlite3-multiple-ciphers/lib/index.js`
  )) as { default: new (path: string) => SqliteDb }
  return { plain: DatabaseSync as unknown as new (path: string) => SqliteDb, encrypted: mod.default }
}

interface SqliteStmt {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface SqliteDb {
  exec(sql: string): unknown
  prepare(sql: string): SqliteStmt
  pragma(source: string, options?: { simple?: boolean }): unknown
  close(): unknown
}

const DB_SCHEMA = `
CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, created_at INTEGER);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, seq INTEGER, role TEXT, text TEXT);
CREATE INDEX messages_by_session ON messages(session_id, seq);
CREATE TABLE memories (id TEXT PRIMARY KEY, text TEXT);
CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize='trigram case_sensitive 1');
CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
`

interface MessageRow {
  sessionId: string
  seq: number
  role: string
  text: string
}

function collectMessages(dir: string): { sessions: Array<{ id: string; title: string; createdAt: number }>; messages: MessageRow[] } {
  const projects = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf8')) as {
    sessions: Array<{ id: string; title: string; createdAt: number }>
  }
  const messages: MessageRow[] = []
  for (const file of listSessionEventFiles(dir)) {
    const sessionId = file.split('/').slice(-2)[0] ?? ''
    let seq = 0
    for (const event of parseEventsFile(file)) {
      if (event.type !== 'message') continue
      messages.push({ sessionId, seq, role: 'message', text: event.text ?? '' })
      seq += 1
    }
  }
  return { sessions: projects.sessions, messages }
}

function setPragma(db: SqliteDb, expression: string): void {
  if (typeof (db as { pragma?: unknown }).pragma === 'function') {
    db.pragma(expression)
    return
  }
  db.exec(`PRAGMA ${expression}`)
}

function openDb(driver: new (path: string) => SqliteDb, path: string, key: string | null): SqliteDb {
  const db = new driver(path)
  if (key) {
    setPragma(db, 'temp_store = MEMORY')
    setPragma(db, "cipher='sqlcipher'")
    setPragma(db, 'legacy=4')
    setPragma(db, `key='${key}'`)
  }
  setPragma(db, 'journal_mode = WAL')
  setPragma(db, 'synchronous = NORMAL')
  return db
}

function buildDb(db: SqliteDb, sessions: Array<{ id: string; title: string; createdAt: number }>, messages: MessageRow[], memories: string[]): void {
  db.exec(DB_SCHEMA)
  const insertSession = db.prepare('INSERT INTO sessions(id, project_id, title, created_at) VALUES (?, ?, ?, ?)')
  const insertMessage = db.prepare('INSERT INTO messages(session_id, seq, role, text) VALUES (?, ?, ?, ?)')
  const insertMemory = db.prepare('INSERT INTO memories(id, text) VALUES (?, ?)')
  db.exec('BEGIN')
  sessions.forEach((session, index) => insertSession.run(session.id, `p${(index % 4) + 1}`, session.title, session.createdAt))
  for (let i = 0; i < messages.length; i += 1) {
    const row = messages[i]!
    insertMessage.run(row.sessionId, row.seq, row.role, row.text)
    if (i > 0 && i % 1000 === 0) {
      db.exec('COMMIT')
      db.exec('BEGIN')
    }
  }
  memories.forEach((text, index) => insertMemory.run(`m${index}`, text))
  db.exec('COMMIT')
}

function dbFilesSize(dbPath: string): { main: number; wal: number; shm: number; total: number } {
  const size = (suffix: string): number => (existsSync(`${dbPath}${suffix}`) ? statSync(`${dbPath}${suffix}`).size : 0)
  const main = size('')
  const wal = size('-wal')
  const shm = size('-shm')
  return { main, wal, shm, total: main + wal + shm }
}

async function runDataset(name: string, spec: Parameters<typeof writeSyntheticLegacyStorage>[1], reps: number) {
  const root = mkdtempSync(join(tmpdir(), `nioma-storage-bench-${name}-`))
  const sourceDir = join(root, 'device-a')
  const summary: StorageSummary = writeSyntheticLegacyStorage(sourceDir, spec)
  const files = listSessionEventFiles(sourceDir)
  const memoryText = JSON.parse(readFileSync(join(sourceDir, 'memory.json'), 'utf8')) as { entries: unknown[] }

  // 加密原型：先单独测迁移耗时（每轮独立目录），再构造一份常驻加密目录供文件层操作。
  const migrationSamples: Sample[] = []
  for (let i = 0; i < reps; i += 1) {
    const rootI = join(root, `protected-${i}`)
    const providerI = new FileKeyProvider({
      dataDir: rootI,
      keyring: new MockSystemKeyring(`bench-${name}-${i}`),
    })
    const migrator = new StorageMigrator({
      sourceDir,
      encryptedRoot: join(rootI, 'encrypted'),
      provider: providerI,
    })
    const cpuStart = process.cpuUsage()
    const heapStart = process.memoryUsage().heapUsed
    const start = process.hrtime.bigint()
    const result = await migrator.run()
    if (result.state !== 'completed') throw new Error(`migration failed: ${JSON.stringify(result)}`)
    const ms = Number(process.hrtime.bigint() - start) / 1e6
    const cpu = process.cpuUsage(cpuStart)
    migrationSamples.push({
      ms,
      cpuMs: (cpu.user + cpu.system) / 1000,
      heapDeltaBytes: process.memoryUsage().heapUsed - heapStart,
    })
    rmSync(rootI, { recursive: true, force: true })
  }
  const protoRoot = join(root, 'protected-base')
  const provider = new FileKeyProvider({
    dataDir: protoRoot,
    keyring: new MockSystemKeyring(`bench-${name}-base`),
  })
  const migrated = await new StorageMigrator({
    sourceDir,
    encryptedRoot: join(protoRoot, 'encrypted'),
    provider,
  }).run()
  if (migrated.state !== 'completed') throw new Error('base migration failed')
  const store = new EncryptedStore({
    dir: join(protoRoot, 'encrypted', migrated.generation),
    provider,
    purpose: 'storage',
  })

  // 文件层操作
  const firstFile = files[0]!
  const appendPlainPath = join(root, 'append-plain.jsonl')
  writeFileSync(appendPlainPath, `${JSON.stringify({ type: 'message', text: 'init' })}\n`)
  const appendEncStore = new EncryptedStore({ dir: join(root, 'append-enc'), provider })
  const appendWriter = appendEncStore.createJsonlWriter('events.enc')

  const fileOps = {
    singleMessageAppendPlain: measure(reps, () => {
      appendFileSync(appendPlainPath, `${JSON.stringify({ type: 'message', text: '中文追加' })}\n`)
    }),
    singleMessageAppendEncrypted: measure(reps, () => {
      appendWriter.append({ type: 'message', text: '中文追加' })
    }),
    loadSessionPlain: measure(reps, () => {
      const rows = parseEventsFile(firstFile)
      if (rows.length === 0) throw new Error('empty')
    }),
    loadSessionEncrypted: measure(reps, () => {
      const rel = `${firstFile.slice(sourceDir.length + 1)}.enc`
      const text = store.readFileOrNull(rel)?.toString('utf8') ?? ''
      const rows = text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
      if (rows.length === 0) throw new Error('empty')
    }),
    readAllSessionsPlain: measure(reps, () => {
      let count = 0
      for (const file of files) count += parseEventsFile(file).length
      if (count === 0) throw new Error('empty')
    }),
    readAllSessionsEncrypted: measure(reps, () => {
      let count = 0
      for (const file of files) {
        const rel = `${file.slice(sourceDir.length + 1)}.enc`
        const text = store.readFileOrNull(rel)?.toString('utf8') ?? ''
        count += text.split('\n').filter(Boolean).length
      }
      if (count === 0) throw new Error('empty')
    }),
    paginateLast50Plain: measure(reps, () => {
      const rows = parseEventsFile(firstFile).slice(-50)
      if (rows.length === 0) throw new Error('empty')
    }),
    paginateLast50Encrypted: measure(reps, () => {
      const rel = `${firstFile.slice(sourceDir.length + 1)}.enc`
      const text = store.readFileOrNull(rel)?.toString('utf8') ?? ''
      const rows = text.split('\n').filter(Boolean).slice(-50)
      if (rows.length === 0) throw new Error('empty')
    }),
    fullTextSearchPlain: measure(reps, () => {
      let hits = 0
      for (const file of files) {
        const text = readFileSync(file, 'utf8')
        let index = text.indexOf('中文消息')
        while (index >= 0) {
          hits += 1
          index = text.indexOf('中文消息', index + 1)
        }
      }
      if (hits === 0) throw new Error('no hits')
    }),
    fullTextSearchEncrypted: measure(reps, () => {
      let hits = 0
      for (const file of files) {
        const rel = `${file.slice(sourceDir.length + 1)}.enc`
        const text = store.readFileOrNull(rel)?.toString('utf8') ?? ''
        let index = text.indexOf('中文消息')
        while (index >= 0) {
          hits += 1
          index = text.indexOf('中文消息', index + 1)
        }
      }
      if (hits === 0) throw new Error('no hits')
    }),
    memoryReadPlain: measure(reps, () => {
      const parsed = JSON.parse(readFileSync(join(sourceDir, 'memory.json'), 'utf8')) as { entries: unknown[] }
      if (parsed.entries.length !== memoryText.entries.length) throw new Error('mismatch')
    }),
    memoryReadEncrypted: measure(reps, () => {
      const parsed = store.readJson<{ entries: unknown[] }>('memory.json.enc')
      if (parsed.entries.length !== memoryText.entries.length) throw new Error('mismatch')
    }),
  }

  // 备份与恢复
  const backupFile = join(root, 'backup.niomabak')
  const passphrase = 'benchmark-passphrase-2026'
  const backupSample = timed(() => {
    createEncryptedBackup({ sourceDir, outputFile: backupFile, passphrase, sourceInstanceId: 'bench-instance' })
  })
  const restoreSamples: Sample[] = []
  for (let i = 0; i < reps; i += 1) {
    const target = join(root, `restore-${i}`)
    restoreSamples.push(
      timed(() => {
        restoreEncryptedBackup({ backupFile, targetDir: target, passphrase })
      }),
    )
  }

  // SQLite 对比（明文 vs SQLCipher 兼容加密）
  const { sessions, messages } = collectMessages(sourceDir)
  const memoryLines = memoryText.entries.map((entry) => JSON.stringify(entry))
  const drivers = await loadSqliteDriver()
  const dbResults: Record<string, unknown> = {}
  for (const [mode, key] of [
    ['plain', null],
    ['encrypted', createHash('sha256').update(`bench-key-${name}`).digest('base64').slice(0, 32)],
  ] as const) {
    const dbPath = join(root, `db-${mode}.sqlite`)
    const driver = mode === 'plain' ? drivers.plain : drivers.encrypted
    const buildSample = timed(() => {
      const db = openDb(driver, dbPath, key)
      buildDb(db, sessions, messages, memoryLines)
      db.close()
    })
    const db = openDb(driver, dbPath, key)
    const openSample = timed(() => {
      const probe = openDb(driver, dbPath, key)
      const row = probe.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }
      if (Number(row.c) !== messages.length) throw new Error('count mismatch')
      probe.close()
    })
    const insertSingleSample = measure(reps, () => {
      db.prepare('INSERT INTO messages(session_id, seq, role, text) VALUES (?, ?, ?, ?)').run('bench', -1, 'message', '单条写入中文')
    })
    const listSample = measure(reps, () => {
      const rows = db.prepare('SELECT id, title FROM sessions ORDER BY created_at DESC LIMIT 50').all() as unknown[]
      if (rows.length === 0) throw new Error('empty')
    })
    const pageSample = measure(reps, () => {
      const rows = db
        .prepare('SELECT seq, text FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT 50')
        .all(sessions[0]?.id ?? '') as unknown[]
      if (rows.length === 0) throw new Error('empty')
    })
    const ftsSample = measure(reps, () => {
      const rows = db.prepare("SELECT COUNT(*) AS c FROM messages_fts WHERE messages_fts MATCH ?").get('"中文消息"') as { c: number }
      if (Number(rows.c) === 0) throw new Error('no fts hits')
    })
    const keywordSample = measure(reps, () => {
      const rows = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE text LIKE '%中文消息%'").get() as { c: number }
      if (Number(rows.c) === 0) throw new Error('no keyword hits')
    })
    const memorySample = measure(reps, () => {
      const rows = db.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }
      if (Number(rows.c) === 0) throw new Error('empty')
    })
    const sizes = dbFilesSize(dbPath)
    setPragma(db, 'wal_checkpoint(TRUNCATE)')
    const sizesAfterCheckpoint = dbFilesSize(dbPath)
    db.close()
    dbResults[mode] = {
      buildAndInsertBatchMs: Number(buildSample.ms.toFixed(3)),
      buildAndInsertBatchCpuMs: Number(buildSample.cpuMs.toFixed(3)),
      openAndCount: openSample,
      insertSingle: insertSingleSample,
      listRecentSessions: listSample,
      paginateMessages: pageSample,
      fullTextSearchFts5: ftsSample,
      keywordLikeQuery: keywordSample,
      memoryQuery: memorySample,
      dbSizeBytes: sizes,
      dbSizeBytesAfterCheckpoint: sizesAfterCheckpoint,
    }
  }

  const result = {
    dataset: name,
    spec,
    summary: {
      sessions: summary.sessions,
      messages: summary.messages,
      toolRecords: summary.toolRecords,
      totalBytes: summary.totalBytes,
      files: summary.fileCount,
    },
    fileOps,
    migration: { medianMs: statOf(migrationSamples).median, ...statOf(migrationSamples) },
    backup: { ms: Number(backupSample.ms.toFixed(3)), bytes: statSync(backupFile).size },
    restore: statOf(restoreSamples),
    database: dbResults,
    limits: [
      '本评测为隔离原型与合成数据，不代表正式产品路径的整体启动/交互性能',
      '未清空操作系统页缓存（冷/暖仅指当前进程首次与后续采样）',
      '加密原型文件层对分页/检索需解密整份会话文件，尚未实现分段或加密索引',
    ],
  }
  rmSync(root, { recursive: true, force: true })
  return result
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const startedAt = Date.now()
  const results: Record<string, unknown> = {}
  for (const name of args.datasets) {
    const config = DATASETS[name]
    if (!config) throw new Error(`未知数据集：${name}`)
    console.error(`[storage-benchmark] ${name} 开始…`)
    const datasetStarted = Date.now()
    results[name] = await runDataset(name, config.spec, Math.min(config.reps, args.reps))
    console.error(`[storage-benchmark] ${name} 完成（${Date.now() - datasetStarted}ms）`)
  }
  const output = {
    generatedAt: new Date().toISOString(),
    runtime: {
      bun: process.versions.bun ?? null,
      node: process.versions.node ?? null,
      platform: process.platform,
      arch: process.arch,
      cpus: (await import('node:os')).cpus().length,
      totalMemoryMB: Math.round((await import('node:os')).totalmem() / 1024 / 1024),
      electronProductPath: 'unavailable',
      note: '隔离原型基准；应用启动至可交互时间（TUI）未接入，标记 unavailable',
    },
    settings: {
      datasets: args.datasets,
      repsCap: args.reps,
      samplesPerOp: 'warm = reps 次，cold = 当前进程首次调用',
      syntheticOnly: true,
    },
    results,
    totalDurationMs: Date.now() - startedAt,
  }
  const json = `${JSON.stringify(output, null, 2)}\n`
  if (args.out) writeFileSync(args.out, json)
  process.stdout.write(json)
}

await main()
