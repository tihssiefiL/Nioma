/**
 * M9 第二轮：追加式加密存储 vs 明文 vs 整文件加密性能基线（隔离合成数据）。
 *
 * 运行：
 *   bun run scripts/benchmark-storage-append.ts --out <result.json>
 *
 * 对比对象（同一机器、同一进程、同一组合成记录）：
 * A. 现有明文记录存储：events.jsonl 逐行 JSON 追加/整份读取（与 SessionLog 现有形态一致）
 * B. 第十六轮整文件加密原型：EncryptedStore.writeJsonl / readJsonl 整份解密再重写
 * C. 本轮追加式加密原型：EncryptedAppendLog（单条追加 O(1)，最新/区间读取按索引定位）
 *
 * 说明与边界：
 * - 仅使用临时目录中确定性生成的合成记录；不读取任何真实用户数据。
 * - 运行时为 Bun 直接执行原型，不等价于 Electron 主进程/utilityProcess 运行性能；
 *   同步加密操作会阻塞当前事件循环，脚本记录每次操作的同步耗时作为阻塞上界。
 * - 不清理操作系统页缓存；rep 取中位数并保留最小值/最大值。
 */
import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import {
  EncryptedAppendLog,
  buildSearchDocumentsFromAppendLog,
  exportEncryptedAppendBackup,
  restoreEncryptedAppendBackup,
} from '../apps/desktop/src/main/storage/prototype/encrypted-append-store'
import { EncryptedStore } from '../apps/desktop/src/main/storage/prototype/encrypted-store'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createEncryptedArchive, readEncryptedArchive } from '../apps/desktop/src/main/storage/prototype/backup'

interface Args {
  out: string | null
  reps: number
  scales: number[]
}

function parseArgs(argv: string[]): Args {
  const args: Args = { out: null, reps: 2, scales: [100, 1000, 10000, 100000] }
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i]
    if (value === '--out') args.out = argv[++i] ?? null
    else if (value === '--reps') args.reps = Math.max(1, Number(argv[++i] ?? '2'))
    else if (value === '--scales') {
      args.scales = (argv[++i] ?? '')
        .split(',')
        .map((item) => Number(item.trim()))
        .filter((n) => Number.isFinite(n) && n > 0)
    }
  }
  return args
}

interface Sample {
  ms: number
  cpuMs: number
  rssDelta: number
  loopMaxMs?: number
}

function timed(fn: () => void, monitorLoop = false): Sample {
  const cpuStart = process.cpuUsage()
  const rssStart = process.memoryUsage().rss
  const loop = monitorLoop ? monitorEventLoopDelay({ resolution: 10 }) : null
  loop?.enable()
  const start = process.hrtime.bigint()
  fn()
  const ms = Number(process.hrtime.bigint() - start) / 1e6
  loop?.disable()
  const cpu = process.cpuUsage(cpuStart)
  return {
    ms: Number(ms.toFixed(3)),
    cpuMs: Number(((cpu.user + cpu.system) / 1000).toFixed(3)),
    rssDelta: process.memoryUsage().rss - rssStart,
    ...(loop ? { loopMaxMs: Number((loop.max / 1e6).toFixed(3)) } : {}),
  }
}

function statOf(samples: Sample[]): {
  median: number
  min: number
  max: number
  samples: number
  cpuMedianMs: number
  rssDeltaMax: number
  loopMaxMs?: number
} {
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median =
    sorted.length % 2 === 0
      ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
      : (sorted[mid] ?? 0)
  const cpus = samples.map((s) => s.cpuMs).sort((a, b) => a - b)
  const loops = samples
    .map((s) => s.loopMaxMs)
    .filter((value): value is number => typeof value === 'number')
  return {
    median: Number(median.toFixed(3)),
    min: Number((sorted[0] ?? 0).toFixed(3)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
    samples: samples.length,
    cpuMedianMs: cpus[Math.floor(cpus.length / 2)] ?? 0,
    rssDeltaMax: Math.max(0, ...samples.map((s) => s.rssDelta)),
    ...(loops.length > 0 ? { loopMaxMs: Math.max(...loops) } : {}),
  }
}

function measure(
  reps: number,
  fn: () => void,
  options: { monitorLoop?: boolean } = {},
): ReturnType<typeof statOf> & { coldMs: number } {
  const cold = timed(fn, options.monitorLoop)
  const samples: Sample[] = []
  for (let i = 0; i < Math.max(1, reps); i += 1) {
    samples.push(timed(fn, options.monitorLoop))
  }
  return { coldMs: cold.ms, ...statOf(samples) }
}

function hashRecords(records: Array<Record<string, unknown>>): string {
  const hash = createHash('sha256')
  for (const record of records) {
    hash.update(`${String(record.id)}|${String(record.type)}|${String(record.text ?? record.output ?? '')}\n`)
  }
  return hash.digest('hex')
}

const RICH_MD = `# 合成技术文档\n\n${'```ts\nexport function step(v: number) { return v * 2 }\n```\n\n'.repeat(80)}`

function generateRecords(count: number): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = []
  for (let i = 0; i < count; i += 1) {
    const kind = i % 10
    if (kind === 0) {
      records.push({
        id: `tool-call-${i}`,
        sessionId: 'bench-session',
        type: 'tool_call',
        toolCallId: `call-${i}`,
        name: 'read',
        input: { path: `src/module-${i}.ts` },
        timestamp: 1_700_000_000_000 + i,
        seq: i,
      })
    } else if (kind === 1) {
      records.push({
        id: `tool-result-${i}`,
        sessionId: 'bench-session',
        type: 'tool_result',
        toolCallId: `call-${i - 1}`,
        output: `工具输出 ${i}：${'x'.repeat(128)}`,
        timestamp: 1_700_000_000_000 + i,
        seq: i,
      })
    } else if (kind === 2) {
      records.push({
        id: `log-ref-${i}`,
        sessionId: 'bench-session',
        type: 'log_reference',
        ref: `logs/build-${i}.txt`,
        bytes: 1024 * 1024,
        summary: '大型构建日志引用',
        timestamp: 1_700_000_000_000 + i,
        seq: i,
      })
    } else if (i % 50 === 3) {
      records.push({
        id: `assistant-rich-${i}`,
        sessionId: 'bench-session',
        runId: `run-${Math.floor(i / 20)}`,
        type: 'message',
        role: 'assistant',
        text: `大型 Markdown 回答 ${i}\n${RICH_MD}`,
        timestamp: 1_700_000_000_000 + i,
        seq: i,
      })
    } else {
      records.push({
        id: `msg-${i}`,
        sessionId: 'bench-session',
        runId: `run-${Math.floor(i / 20)}`,
        type: 'message',
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `合成消息 ${i} 🚀 中文与特殊字符 <>&"' 换行\n第二行 ${i % 7 === 0 ? 'ALPHA_NEEDLE' : ''}`,
        timestamp: 1_700_000_000_000 + i,
        seq: i,
      })
    }
  }
  return records
}

interface ScaleResult {
  recordCount: number
  plaintext: Record<string, unknown>
  wholeFileEncrypted: Record<string, unknown>
  appendEncrypted: Record<string, unknown>
  consistency: Record<string, unknown>
  resources: Record<string, unknown>
}

function runScale(recordCount: number, reps: number): ScaleResult {
  const root = mkdtempSync(join(tmpdir(), `nioma-append-bench-${recordCount}-`))
  const keyring = new MockSystemKeyring('bench-acct', randomBytes(32))
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring })
  const records = generateRecords(recordCount)
  const singleAppendRecords = generateRecords(24).map((record, index) => ({
    ...record,
    id: `single-${index}`,
  }))
  const needle = 'ALPHA_NEEDLE'
  const effectiveReps = recordCount >= 100_000 ? 1 : reps

  try {
    // ------------------------------------------------------------ A 明文存储
    const plainPath = join(root, 'events.jsonl')
    const plainHeader = `${JSON.stringify({ type: 'session/header', formatVersion: 1, createdAt: 1 })}\n`
    const plainBatch = timed(() => {
      const fd = openSync(plainPath, 'w')
      try {
        writeSync(fd, Buffer.from(plainHeader, 'utf8'))
        let chunk: string[] = []
        for (const record of records) {
          chunk.push(`${JSON.stringify(record)}\n`)
          if (chunk.length >= 500) {
            writeSync(fd, Buffer.from(chunk.join(''), 'utf8'))
            chunk = []
          }
        }
        if (chunk.length > 0) writeSync(fd, Buffer.from(chunk.join(''), 'utf8'))
      } finally {
        closeSync(fd)
      }
    })
    const plainSingleSamples: Sample[] = []
    const extraPlainPath = join(root, 'events-single.jsonl')
    copyFileSync(plainPath, extraPlainPath)
    for (let i = 0; i < singleAppendRecords.length; i += 1) {
      plainSingleSamples.push(
        timed(() => {
          appendFileSync(extraPlainPath, `${JSON.stringify(singleAppendRecords[i])}\n`, 'utf8')
        }),
      )
    }
    const readPlainAll = (): Array<Record<string, unknown>> => {
      const text = readFileSync(plainPath, 'utf8')
      const list: Array<Record<string, unknown>> = []
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        const parsed = JSON.parse(line) as { type?: string }
        if (parsed.type === 'session/header') continue
        list.push(parsed as Record<string, unknown>)
      }
      return list
    }
    const plainOpenAll = measure(effectiveReps, () => {
      const list = readPlainAll()
      if (list.length !== recordCount) throw new Error('plain count mismatch')
    })
    const plainLatest = measure(
      effectiveReps,
      () => {
        const text = readFileSync(plainPath, 'utf8')
        const lines = text.split('\n').filter((line) => line.trim() !== '')
        const tail = lines.slice(Math.max(1, lines.length - 80))
        if (tail.length !== Math.min(80, recordCount)) throw new Error('plain latest mismatch')
        for (const line of tail) JSON.parse(line)
      },
      { monitorLoop: true },
    )
    const plainMid = measure(effectiveReps, () => {
      const list = readPlainAll()
      const start = Math.floor(recordCount / 2)
      const slice = list.slice(start, start + Math.min(80, recordCount))
      if (slice.length === 0) throw new Error('plain mid empty')
    })
    const plainFull = measure(effectiveReps, () => {
      const list = readPlainAll()
      let chars = 0
      for (const record of list) chars += String(record.text ?? record.output ?? '').length
      if (chars < 0) throw new Error('unreachable')
    })
    const plainSearch = measure(effectiveReps, () => {
      let hits = 0
      for (const record of readPlainAll()) {
        if (String(record.text ?? record.output ?? '').includes(needle)) hits += 1
      }
      if (hits < 0) throw new Error('unreachable')
    })
    const plainBackupFile = join(root, 'plain-backup.jsonl')
    const plainBackup = measure(effectiveReps, () => {
      copyFileSync(plainPath, plainBackupFile)
    })
    // 中断恢复基线：明文截断尾部半行后，读取忽略损坏行并继续追加（SessionLog 语义）。
    const plainTailPath = join(root, 'events-tail.jsonl')
    copyFileSync(plainPath, plainTailPath)
    appendFileSync(plainTailPath, '{"id":"partial","text":"半截')
    const plainRecovery = measure(effectiveReps, () => {
      appendFileSync(plainTailPath, '"}\n', 'utf8')
      const lines = readFileSync(plainPath, 'utf8').split('\n').length
      if (lines < 0) throw new Error('unreachable')
    })

    // ------------------------------------------------ B 第十六轮整文件加密原型
    provider.getOrCreateKey('storage', { create: true })
    const wholeStore = new EncryptedStore({
      dir: join(root, 'whole'),
      provider,
      purpose: 'storage',
    })
    const wholeBatch = measure(
      effectiveReps,
      () => {
        wholeStore.writeJsonl('session.enc.jsonl', records)
      },
      { monitorLoop: true },
    )
    const wholeFile = join(root, 'whole', 'session.enc.jsonl')
    const wholeSize = statSync(wholeFile).size
    const wholeSingleSamples: Sample[] = []
    for (let i = 0; i < Math.min(singleAppendRecords.length, recordCount >= 10_000 ? 1 : 3); i += 1) {
      wholeSingleSamples.push(
        timed(
          () => {
            const existing = wholeStore.readJsonl<Record<string, unknown>>('session.enc.jsonl')
            existing.push(singleAppendRecords[i]!)
            wholeStore.writeJsonl('session.enc.jsonl', existing)
          },
          true,
        ),
      )
    }
    // 恢复原文件供后续读取对比。
    wholeStore.writeJsonl('session.enc.jsonl', records)
    const wholeFull = measure(
      effectiveReps,
      () => {
        const list = wholeStore.readJsonl<Record<string, unknown>>('session.enc.jsonl')
        if (list.length !== recordCount) throw new Error('whole count mismatch')
      },
      { monitorLoop: true },
    )
    const wholeLatest = measure(effectiveReps, () => {
      const list = wholeStore.readJsonl<Record<string, unknown>>('session.enc.jsonl')
      const tail = list.slice(-80)
      if (tail.length !== Math.min(80, recordCount)) throw new Error('whole latest mismatch')
    })
    const wholeMid = measure(effectiveReps, () => {
      const list = wholeStore.readJsonl<Record<string, unknown>>('session.enc.jsonl')
      const start = Math.floor(recordCount / 2)
      if (list.slice(start, start + 5).length === 0) throw new Error('whole mid empty')
    })
    const wholeSearch = measure(effectiveReps, () => {
      let hits = 0
      for (const record of wholeStore.readJsonl<Record<string, unknown>>('session.enc.jsonl')) {
        if (String(record.text ?? record.output ?? '').includes(needle)) hits += 1
      }
      if (hits < 0) throw new Error('unreachable')
    })
    const wholeBackupFile = join(root, 'whole-backup.niomabak')
    const wholeBackup = measure(effectiveReps, () => {
      createEncryptedArchive({
        files: { 'session.enc.jsonl': readFileSync(wholeFile) },
        outputFile: wholeBackupFile,
        passphrase: 'benchmark-synthetic-pass-2026',
        sourceInstanceId: 'bench',
      })
    })
    const wholeRestore = measure(effectiveReps, () => {
      const restored = readEncryptedArchive(wholeBackupFile, 'benchmark-synthetic-pass-2026')
      if (!restored.files['session.enc.jsonl']) throw new Error('whole backup missing')
    })
    // 整文件加密的「崩溃恢复」：中断只可能留下临时文件，原文件保持原子替换前的完整版本。
    const wholeRecovery = measure(effectiveReps, () => {
      const tmpPath = `${wholeFile}.${process.pid}.dead.tmp`
      writeFileSync(tmpPath, 'partial')
      const entries = readFileSync(wholeFile)
      if (entries.length === 0) throw new Error('whole file empty')
    })

    // ----------------------------------------------- C 本轮追加式加密原型
    const keyProvider = provider
    const appendPath = join(root, 'append', 'session.append.enc')
    const appendBatch = measure(
      effectiveReps,
      () => {
        rmSync(join(root, 'append'), { recursive: true, force: true })
        const log = EncryptedAppendLog.open({
          filePath: appendPath,
          sessionId: 'bench-session',
          provider: keyProvider,
          syncMode: 'close',
        })
        for (const record of records) log.append(record)
        log.close()
      },
      { monitorLoop: true },
    )
    const appendLog = EncryptedAppendLog.open({
      filePath: appendPath,
      sessionId: 'bench-session',
      provider: keyProvider,
      syncMode: 'each',
    })
    if (appendLog.info.recordCount !== recordCount) throw new Error('append count mismatch')
    const appendSingleSamples: Sample[] = []
    for (const record of singleAppendRecords) {
      appendSingleSamples.push(timed(() => appendLog.append(record)))
    }
    // 删除额外单条追加记录以保持规模一致：直接重开干净文件做读取基准。
    appendLog.close()
    rmSync(join(root, 'append'), { recursive: true, force: true })
    const appendBuildAgain = EncryptedAppendLog.open({
      filePath: appendPath,
      sessionId: 'bench-session',
      provider: keyProvider,
      syncMode: 'close',
    })
    for (const record of records) appendBuildAgain.append(record)
    appendBuildAgain.close()
    const reopenStart = process.hrtime.bigint()
    const reopened = EncryptedAppendLog.open({
      filePath: appendPath,
      sessionId: 'bench-session',
      provider: keyProvider,
      syncMode: 'each',
    })
    const appendOpenMs = Number(process.hrtime.bigint() - reopenStart) / 1e6
    if (reopened.info.recordCount !== recordCount) throw new Error('append reopen count mismatch')
    const appendLatest = measure(effectiveReps, () => {
      const latest = reopened.readLatest(80)
      if (latest.length !== Math.min(80, recordCount)) throw new Error('append latest mismatch')
      if (latest[latest.length - 1]!.index !== recordCount - 1) throw new Error('append latest index')
    })
    const appendMid = measure(effectiveReps, () => {
      const start = Math.floor(recordCount / 2)
      const range = reopened.readRange(start, Math.min(80, recordCount))
      if (range.length === 0) throw new Error('append mid empty')
    })
    const appendFull = measure(
      effectiveReps,
      () => {
        let count = 0
        for (const item of reopened.iterateAll()) {
          count += 1
          if (!item.record) throw new Error('missing record')
        }
        if (count !== recordCount) throw new Error('append full count mismatch')
      },
      { monitorLoop: true },
    )
    const appendSearch = measure(
      effectiveReps,
      () => {
        const docs = buildSearchDocumentsFromAppendLog(reopened)
        if (docs.length !== recordCount) throw new Error('append docs mismatch')
        const hits = docs.filter((doc) => doc.text.includes(needle)).length
        if (hits < 0) throw new Error('unreachable')
      },
      { monitorLoop: true },
    )
    // 备份/恢复
    const appendBackupFile = join(root, 'append-backup.niomabak')
    const appendBackup = measure(effectiveReps, () => {
      exportEncryptedAppendBackup({
        log: reopened,
        outputFile: appendBackupFile,
        passphrase: 'benchmark-synthetic-pass-2026',
      })
    })
    const restoreTarget = join(root, 'append-restored', 'session.append.enc')
    const appendRestore = measure(effectiveReps, () => {
      if (existsSync(restoreTarget)) {
        rmSync(join(root, 'append-restored'), { recursive: true, force: true })
      }
      restoreEncryptedAppendBackup({
        backupFile: appendBackupFile,
        passphrase: 'benchmark-synthetic-pass-2026',
        targetFilePath: restoreTarget,
        sessionId: 'bench-session',
        provider: keyProvider,
      })
    })
    // 异常恢复：关闭后在文件尾追加残缺帧，重新打开并显式修复。
    reopened.close()
    const appendRecovery = measure(
      effectiveReps,
      () => {
        // 每次都先截回干净副本，避免重复追加残缺帧。
        const backupCopy = join(root, 'clean-main.enc')
        if (!existsSync(backupCopy)) {
          copyFileSync(appendPath, backupCopy)
          copyFileSync(`${appendPath}.idx`, `${backupCopy}.idx`)
        }
        copyFileSync(backupCopy, appendPath)
        copyFileSync(`${backupCopy}.idx`, `${appendPath}.idx`)
        appendFileSync(appendPath, Buffer.concat([Buffer.from([0, 0, 0, 64]), Buffer.alloc(12, 0x7b)]))
        const log = EncryptedAppendLog.open({
          filePath: appendPath,
          sessionId: 'bench-session',
          provider: keyProvider,
          syncMode: 'each',
        })
        if (!log.info.incompleteTail) throw new Error('expected incomplete tail')
        log.repairIncompleteTail()
        log.close()
      },
      { monitorLoop: true },
    )
    reopened.close()
    const appendMainSize = statSync(appendPath).size
    const appendIdxSize = statSync(`${appendPath}.idx`).size
    const whole = {
      batchAppendMs: wholeBatch.median,
      batchAppendColdMs: wholeBatch.coldMs,
      batchAppendLoopMaxMs: wholeBatch.loopMaxMs,
      singleAppend: statOf(wholeSingleSamples),
      openAll: wholeFull,
      readLatest80: wholeLatest,
      readMiddleRange: wholeMid,
      fullRead: wholeFull,
      searchRebuild: wholeSearch,
      crashRecovery: wholeRecovery,
      backupCreate: wholeBackup,
      backupRestore: wholeRestore,
      diskBytes: wholeSize,
      tempPeakBytes: wholeSize,
      limitations: ['最新/中间读取必须解密整份文件（O(n)）', '单条追加需重写整个文件（O(n) 加密）'],
    }
    const plaintext = {
      batchAppendMs: Number(plainBatch.ms.toFixed(3)),
      batchAppendLoopMaxMs: null,
      singleAppend: statOf(plainSingleSamples),
      openAll: plainOpenAll,
      readLatest80: plainLatest,
      readMiddleRange: plainMid,
      fullRead: plainFull,
      searchRebuild: plainSearch,
      crashRecovery: plainRecovery,
      backupCreate: plainBackup,
      backupRestore: { median: null, note: '明文基线仅统计文件复制；无加密恢复步骤' },
      diskBytes: statSync(plainPath).size,
      tempPeakBytes: plainBackupFile ? statSync(plainBackupFile).size : 0,
      limitations: ['明文静态暴露，任何本地读取均可获得全文'],
    }
    const appendEncrypted = {
      batchAppendMs: appendBatch.median,
      batchAppendColdMs: appendBatch.coldMs,
      batchAppendLoopMaxMs: appendBatch.loopMaxMs,
      singleAppend: statOf(appendSingleSamples),
      openMs: Number(appendOpenMs.toFixed(3)),
      readLatest80: appendLatest,
      readMiddleRange: appendMid,
      fullRead: appendFull,
      searchRebuild: appendSearch,
      crashRecovery: appendRecovery,
      backupCreate: appendBackup,
      backupRestore: appendRestore,
      diskBytes: appendMainSize + appendIdxSize,
      mainDiskBytes: appendMainSize,
      indexDiskBytes: appendIdxSize,
      tempPeakBytes: 0,
      syncModeForAppendBatch: 'close',
      syncModeForSingleAppend: 'each',
      limitations: ['最新/中间读取只解密访问记录；索引文件随记录数线性增长（16B/条）'],
    }

    // 业务一致性：明文读取结果与追加式加密读取结果逐项一致（哈希+抽样）。
    const plainRead = readPlainAll()
    const encryptedRead: Array<Record<string, unknown>> = []
    const verifyLog = EncryptedAppendLog.open({
      filePath: appendPath,
      sessionId: 'bench-session',
      provider: keyProvider,
      syncMode: 'each',
    })
    for (const item of verifyLog.iterateAll()) encryptedRead.push(item.record as Record<string, unknown>)
    verifyLog.close()
    const consistency = {
      recordCountMatch: plainRead.length === encryptedRead.length,
      orderAndContentHashMatch: hashRecords(plainRead) === hashRecords(encryptedRead),
      firstId: String(encryptedRead[0]?.id ?? ''),
      lastId: String(encryptedRead[encryptedRead.length - 1]?.id ?? ''),
      plainHash: hashRecords(plainRead),
      encryptedHash: hashRecords(encryptedRead),
    }

    const resources = {
      rssBeforeBytes: process.memoryUsage().rss,
      rssAfterBytes: process.memoryUsage().rss,
      peakRssObservedBytes: Math.max(
        process.memoryUsage().rss,
        plainFull.rssDeltaMax,
        wholeFull.rssDeltaMax,
        appendFull.rssDeltaMax,
      ),
      note: 'rss/CPU 为当前进程采样，包含同一进程内前序测试的分配影响；仅用于同机对照',
    }

    return {
      recordCount,
      plaintext,
      wholeFileEncrypted: whole,
      appendEncrypted,
      consistency,
      resources,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const startedAt = Date.now()
  const results: Record<string, ScaleResult> = {}
  for (const scale of args.scales) {
    console.error(`[append-benchmark] ${scale} 条记录开始…`)
    results[String(scale)] = runScale(scale, args.reps)
    console.error(`[append-benchmark] ${scale} 条记录完成`)
  }
  const os = await import('node:os')
  const output = {
    generatedAt: new Date().toISOString(),
    runtime: {
      bun: process.versions.bun ?? null,
      node: process.versions.node ?? null,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemoryMB: Math.round(os.totalmem() / 1024 / 1024),
      electronRuntime: 'not-measured-in-this-script',
      note: '隔离原型基准（Bun 直接执行）；同步加密操作阻塞当前事件循环，同步耗时即阻塞上界',
    },
    settings: {
      scales: args.scales,
      repsCap: args.reps,
      dataset: '合成混合记录（含中文/Emoji/工具调用与结果/日志引用/大型 Markdown）',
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
