import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, KeyError, MockSystemKeyring } from './key-provider'
import {
  AppendLogError,
  EncryptedAppendLog,
  buildSearchDocumentsFromAppendLog,
  exportEncryptedAppendBackup,
  restoreEncryptedAppendBackup,
} from './encrypted-append-store'
import { readEncryptedBackup } from './backup'

/**
 * E1–E24：追加式加密会话存储原型功能验证（隔离临时目录与合成记录）。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-append-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

interface Fixture {
  dataDir: string
  filePath: string
  keyringAccount: string
  rootKey: Buffer
  keyring: MockSystemKeyring
  provider: FileKeyProvider
}

function fixture(prefix = 'nioma-append-'): Fixture {
  const dataDir = tempDir(prefix)
  const keyringAccount = 'append-acct'
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring(keyringAccount, rootKey)
  const provider = new FileKeyProvider({ dataDir, keyring })
  return {
    dataDir,
    filePath: join(dataDir, 'sessions', 's0001', 'events.append.enc'),
    keyringAccount,
    rootKey,
    keyring,
    provider,
  }
}

function openLog(
  fx: Fixture,
  sessionId = 's0001',
  extra: Partial<Parameters<typeof EncryptedAppendLog.open>[0]> = {},
): EncryptedAppendLog {
  return EncryptedAppendLog.open({
    filePath: fx.filePath,
    sessionId,
    provider: fx.provider,
    ...extra,
  })
}

function record(index: number, text?: string): Record<string, unknown> {
  return {
    id: `m-${index}`,
    sessionId: 's0001',
    runId: `run-${Math.floor(index / 3)}`,
    type: 'message',
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: text ?? `合成消息 ${index} 🚀 中文与特殊字符 <>&"' \`code\`\n第二行`,
    timestamp: 1_700_000_000_000 + index,
    seq: index,
  }
}

describe('E1–E10 基础记录类型、重开、分页与中间区间', () => {
  it('E1–E6 全新加密会话与用户/助手/工具调用/工具结果/大型日志引用', () => {
    const fx = fixture()
    const log = openLog(fx)
    expect(log.info.recordCount).toBe(0)
    const records: Array<Record<string, unknown>> = [
      record(0, '用户消息：请分析项目'),
      record(1, '助手消息：开始分析'),
      {
        id: 'tool-call-1',
        sessionId: 's0001',
        type: 'tool_call',
        toolCallId: 'call-1',
        name: 'read',
        input: { path: 'src/app.ts' },
        timestamp: 1_700_000_000_100,
      },
      {
        id: 'tool-result-1',
        sessionId: 's0001',
        type: 'tool_result',
        toolCallId: 'call-1',
        output: '文件内容合成输出',
        timestamp: 1_700_000_000_200,
      },
      {
        id: 'log-ref-1',
        sessionId: 's0001',
        type: 'log_reference',
        ref: 'logs/build-2026.txt',
        bytes: 987654,
        summary: '大型构建日志引用（合成）',
        timestamp: 1_700_000_000_300,
      },
    ]
    for (const r of records) log.append(r)
    expect(log.info.recordCount).toBe(5)
    for (let i = 0; i < records.length; i += 1) {
      expect(log.readRecord(i)).toEqual(records[i])
    }
    // 文件内不出现任何明文业务内容。
    const raw = readFileSync(fx.filePath).toString('utf8')
    expect(raw).not.toContain('用户消息')
    expect(raw).not.toContain('文件内容合成输出')
    expect(raw).not.toContain('src/app.ts')
    expect(existsSync(`${fx.filePath}.idx`)).toBe(true)
    log.close()
  })

  it('E7 连续追加 10000 条记录：不重写历史文件，顺序与可读性完整', () => {
    const fx = fixture()
    const log = openLog(fx, 's0001', { syncMode: 'close' })
    const started = Date.now()
    for (let i = 0; i < 10_000; i += 1) {
      log.append(record(i))
    }
    const elapsed = Date.now() - started
    expect(log.info.recordCount).toBe(10_000)
    expect(elapsed).toBeLessThan(120_000)
    // 单条追加不重写整个历史：文件大小随记录线性增长（非二次膨胀）。
    const raw = readFileSync(fx.filePath)
    expect(raw.length).toBeGreaterThan(10_000 * 100)
    expect(raw.length).toBeLessThan(10_000 * 600)
    log.close()
    // 重开后不解密即可识别总数。
    const reopenStarted = Date.now()
    const reopened = openLog(fx, 's0001')
    const openMs = Date.now() - reopenStarted
    expect(reopened.info.recordCount).toBe(10_000)
    expect(openMs).toBeLessThan(5_000)
    // 最新 80 条只读取尾部（内容与序号匹配）。
    const latest = reopened.readLatest(80)
    expect(latest).toHaveLength(80)
    expect(latest[0]!.index).toBe(9_920)
    expect(latest[79]!.index).toBe(9_999)
    expect((latest[79]!.record as { id: string }).id).toBe('m-9999')
    // 中间区间。
    const middle = reopened.readRange(5_000, 5)
    expect(middle.map((item) => item.index)).toEqual([5000, 5001, 5002, 5003, 5004])
    expect((middle[2]!.record as { seq: number }).seq).toBe(5002)
    // 流式遍历记录总数（不要求一次性缓存）。
    let count = 0
    let lastId = ''
    for (const item of reopened.iterateAll()) {
      count += 1
      lastId = (item.record as { id: string }).id
    }
    expect(count).toBe(10_000)
    expect(lastId).toBe('m-9999')
    reopened.close()
  })

  it('E8 关闭后重新打开：记录总数、内容与序号一致', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 20; i += 1) log.append(record(i))
    log.close()
    const reopened = openLog(fx)
    expect(reopened.info.recordCount).toBe(20)
    expect(reopened.readRecord(0)).toEqual(record(0))
    expect(reopened.readRecord(19)).toEqual(record(19))
    reopened.close()
  })

  it('E9 分页读取最新消息', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 30; i += 1) log.append(record(i))
    const page1 = log.readLatest(10)
    expect(page1.map((item) => item.index)).toEqual(
      Array.from({ length: 10 }, (_, i) => 20 + i),
    )
    const pageAll = log.readLatest(100)
    expect(pageAll).toHaveLength(30)
    expect(log.readLatest(0)).toEqual([])
    log.close()
  })

  it('E10 读取历史中间区间', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 50; i += 1) log.append(record(i))
    const range = log.readRange(17, 7)
    expect(range.map((item) => item.index)).toEqual([17, 18, 19, 20, 21, 22, 23])
    expect(range.map((item) => (item.record as { seq: number }).seq)).toEqual([
      17, 18, 19, 20, 21, 22, 23,
    ])
    expect(log.readRange(100, 5)).toEqual([])
    log.close()
  })
})

describe('E11–E18 密钥、损坏、尾部中断与并发', () => {
  it('E11 错误密钥：拒绝读取且不破坏原密文', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 5; i += 1) log.append(record(i))
    log.close()
    const bytesBefore = readFileSync(fx.filePath)
    const otherDataDir = tempDir()
    const otherProvider = new FileKeyProvider({
      dataDir: otherDataDir,
      keyring: new MockSystemKeyring('other-account', randomBytes(32)),
    })
    const wrong = EncryptedAppendLog.open({
      filePath: fx.filePath,
      sessionId: 's0001',
      provider: otherProvider,
      create: false,
    })
    expect(() => wrong.readRecord(0)).toThrowError()
    expect(() => wrong.append(record(99))).toThrowError()
    wrong.close()
    expect(readFileSync(fx.filePath).equals(bytesBefore)).toBe(true)
  })

  it('E12 密钥不可用：读取与追加明确失败，解锁后数据完整', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 3; i += 1) log.append(record(i))
    log.close()
    const bytesBefore = readFileSync(fx.filePath)
    fx.keyring.setMode('locked')
    const lockedProvider = new FileKeyProvider({ dataDir: fx.dataDir, keyring: fx.keyring })
    const locked = EncryptedAppendLog.open({
      filePath: fx.filePath,
      sessionId: 's0001',
      provider: lockedProvider,
    })
    expect(() => locked.readRecord(0)).toThrowError(
      expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
    )
    expect(() => locked.append(record(99))).toThrowError(
      expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
    )
    locked.close()
    expect(readFileSync(fx.filePath).equals(bytesBefore)).toBe(true)
    fx.keyring.setMode('available')
    const unlocked = EncryptedAppendLog.open({
      filePath: fx.filePath,
      sessionId: 's0001',
      provider: new FileKeyProvider({ dataDir: fx.dataDir, keyring: fx.keyring }),
    })
    expect(unlocked.info.recordCount).toBe(3)
    expect(unlocked.readRecord(2)).toEqual(record(2))
    unlocked.close()
  })

  it('E13 写入中断产生不完整尾部：明确报告、保留完整记录、显式修复后可继续追加', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 4; i += 1) log.append(record(i))
    const validEnd = statSync(fx.filePath).size
    log.close()
    // 模拟崩溃时的残缺帧：长度前缀 + 半截内容。
    const partial = Buffer.concat([Buffer.from([0, 0, 0, 100]), Buffer.alloc(10, 0x7b)])
    appendFileSync(fx.filePath, partial)
    const reopened = openLog(fx)
    expect(reopened.info.recordCount).toBe(4)
    expect(reopened.info.incompleteTail).toEqual({ offset: validEnd, bytes: 14 })
    expect(reopened.readRecord(3)).toEqual(record(3))
    expect(() => reopened.append(record(4))).toThrowError(
      expect.objectContaining({ code: 'INCOMPLETE_TAIL' }),
    )
    const repaired = reopened.repairIncompleteTail()
    expect(repaired).toEqual({ truncatedBytes: 14, removedOffset: validEnd })
    expect(reopened.info.incompleteTail).toBeUndefined()
    reopened.append(record(4))
    expect(reopened.info.recordCount).toBe(5)
    expect(reopened.readRecord(4)).toEqual(record(4))
    reopened.close()
  })

  it('E14 历史记录出现损坏：读取到损坏记录时显式报错，不静默当作结束', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 5; i += 1) log.append(record(i))
    log.close()
    // 从索引读取记录 2 的偏移，翻转密文内容字节。
    const idx = readFileSync(`${fx.filePath}.idx`)
    const entryPos = 16 + 2 * 16
    const offset = Number(idx.readBigUInt64BE(entryPos))
    const length = idx.readUInt32BE(entryPos + 8)
    const fd = openSync(fx.filePath, 'r+')
    const buf = Buffer.alloc(1)
    readSync(fd, buf, 0, 1, offset + 4 + Math.floor(length / 2))
    buf[0] = (buf[0] ?? 0) ^ 0xff
    writeSync(fd, buf, 0, 1, offset + 4 + Math.floor(length / 2))
    closeSync(fd)
    const reopened = openLog(fx)
    expect(reopened.info.recordCount).toBe(5)
    expect(reopened.readRecord(1)).toEqual(record(1))
    expect(() => reopened.readRecord(2)).toThrowError(
      expect.objectContaining({ code: 'INTEGRITY_FAILED' }),
    )
    // 后续记录仍可按序号读取（定位/分页可用），但遍历到损坏处必须抛错而不是结束。
    expect(reopened.readRecord(3)).toEqual(record(3))
    const seen: number[] = []
    let failed = false
    try {
      for (const item of reopened.iterateAll()) seen.push(item.index)
    } catch (error) {
      failed = error instanceof AppendLogError && error.code === 'INTEGRITY_FAILED'
    }
    expect(failed).toBe(true)
    expect(seen).toEqual([0, 1])
    reopened.close()
  })

  it('E15 会话 ID 与实际数据不匹配：打开或追加均拒绝', () => {
    const fx = fixture()
    const log = openLog(fx, 's0001')
    log.append(record(0))
    log.close()
    expect(() => openLog(fx, 's9999')).toThrowError(
      expect.objectContaining({ code: 'SESSION_MISMATCH' }),
    )
    const ok = openLog(fx, 's0001')
    expect(() =>
      ok.append({ ...record(1), sessionId: 's9999' }),
    ).toThrowError(expect.objectContaining({ code: 'RECORD_SESSION_MISMATCH' }))
    expect(ok.info.recordCount).toBe(1)
    ok.close()
  })

  it('E16 多个会话交替追加：文件、序号与会话归属互不干扰', () => {
    const fx = fixture()
    const logA = EncryptedAppendLog.open({
      filePath: join(fx.dataDir, 'sessions', 's-a', 'events.append.enc'),
      sessionId: 's-a',
      provider: fx.provider,
    })
    const logB = EncryptedAppendLog.open({
      filePath: join(fx.dataDir, 'sessions', 's-b', 'events.append.enc'),
      sessionId: 's-b',
      provider: fx.provider,
    })
    const expectA: Record<string, unknown>[] = []
    const expectB: Record<string, unknown>[] = []
    for (let i = 0; i < 8; i += 1) {
      const a = { ...record(i), id: `a-${i}`, sessionId: 's-a', text: `会话A-${i}` }
      const b = { ...record(i), id: `b-${i}`, sessionId: 's-b', text: `会话B-${i}` }
      logA.append(a)
      logB.append(b)
      expectA.push(a)
      expectB.push(b)
    }
    logA.close()
    logB.close()
    const reopenA = EncryptedAppendLog.open({
      filePath: logA.info.sessionId === 's-a' ? join(fx.dataDir, 'sessions', 's-a', 'events.append.enc') : '',
      sessionId: 's-a',
      provider: fx.provider,
    })
    const reopenB = EncryptedAppendLog.open({
      filePath: join(fx.dataDir, 'sessions', 's-b', 'events.append.enc'),
      sessionId: 's-b',
      provider: fx.provider,
    })
    expect(reopenA.readLatest(100).map((item) => item.record)).toEqual(expectA)
    expect(reopenB.readLatest(100).map((item) => item.record)).toEqual(expectB)
    reopenA.close()
    reopenB.close()
  })

  it('E17 并发追加协调：同会话独占锁拒绝并行写入，持锁进程退出后可继续', async () => {
    const fx = fixture()
    const holder = openLog(fx)
    holder.append(record(0))
    expect(() => openLog(fx)).toThrowError(
      expect.objectContaining({ code: 'LOCKED' }),
    )
    holder.close()
    const reopened = openLog(fx)
    expect(reopened.info.recordCount).toBe(1)
    reopened.close()

    // 独立进程持锁：父进程写入被拒绝；进程关闭后父进程可继续并读到其记录。
    const readyFile = join(fx.dataDir, 'child-ready')
    const goFile = join(fx.dataDir, 'child-go')
    const child = spawn(
      process.execPath,
      [
        join(__dirname, 'fixtures', 'append-child.ts'),
        JSON.stringify({
          dataDir: fx.dataDir,
          filePath: fx.filePath,
          sessionId: 's0001',
          keyringAccount: fx.keyringAccount,
          rootKeyHex: fx.rootKey.toString('hex'),
          hold: { readyFile, goFile },
        }),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const childExit = new Promise<number | null>((resolveExit) => child.on('exit', resolveExit))
    const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
    const deadline = Date.now() + 10_000
    while (!existsSync(readyFile) && Date.now() < deadline) await sleep(20)
    expect(existsSync(readyFile)).toBe(true)
    expect(() => openLog(fx)).toThrowError(expect.objectContaining({ code: 'LOCKED' }))
    writeFileSync(goFile, 'go')
    expect(await childExit).toBe(0)
    const after = openLog(fx)
    expect(after.info.recordCount).toBe(1)
    after.append(record(1))
    expect(after.info.recordCount).toBe(2)
    after.close()
  })

  it('E18 应用进程中断后恢复：残留锁回收、残缺尾部可修复、完整记录保留', () => {
    const fx = fixture()
    const records = Array.from({ length: 5 }, (_, i) => record(i))
    const child = spawnSync(
      process.execPath,
      [
        join(__dirname, 'fixtures', 'append-child.ts'),
        JSON.stringify({
          dataDir: fx.dataDir,
          filePath: fx.filePath,
          sessionId: 's0001',
          keyringAccount: fx.keyringAccount,
          rootKeyHex: fx.rootKey.toString('hex'),
          records,
          exitAfter: 5,
          partialTailBytes: 18,
        }),
      ],
      { encoding: 'utf8', timeout: 30_000 },
    )
    expect(child.status).toBe(70)
    expect(existsSync(`${fx.filePath}.lock`)).toBe(true)
    const reopened = openLog(fx)
    expect(reopened.info.recordCount).toBe(5)
    expect(reopened.info.incompleteTail).toBeDefined()
    expect(reopened.info.incompleteTail!.bytes).toBe(18)
    for (let i = 0; i < 5; i += 1) expect(reopened.readRecord(i)).toEqual(records[i])
    reopened.repairIncompleteTail()
    reopened.append(record(5))
    expect(reopened.info.recordCount).toBe(6)
    expect(reopened.readRecord(5)).toEqual(record(5))
    reopened.close()
    expect(existsSync(`${fx.filePath}.lock`)).toBe(false)
    // 再次重开无重复记录。
    const final = openLog(fx)
    expect(final.info.recordCount).toBe(6)
    expect((final.readLatest(1)[0]!.record as { id: string }).id).toBe('m-5')
    final.close()
  })
})

describe('E19–E24 备份恢复、复杂内容、工具配对与搜索重建', () => {
  it('E19–E20 导出备份与恢复（跨实例重新加密），恢复后继续追加', () => {
    const fx = fixture()
    const log = openLog(fx)
    for (let i = 0; i < 25; i += 1) log.append(record(i))
    const backupFile = join(fx.dataDir, 'append-backup.niomabak')
    const exported = exportEncryptedAppendBackup({
      log,
      outputFile: backupFile,
      passphrase: 'synthetic-append-pass-2026',
    })
    expect(exported.recordCount).toBe(25)
    const logRecords = log.readLatest(25).map((item) => item.record)
    log.close()
    const backupRaw = readFileSync(backupFile, 'utf8')
    expect(backupRaw).not.toContain('合成消息')
    expect(backupRaw).not.toContain('m-1')
    // 备份可被读取校验（按口令加密）。
    const archive = readEncryptedBackup(backupFile, 'synthetic-append-pass-2026')
    expect(archive.manifest.files.map((f) => f.path).sort()).toEqual([
      'meta.json',
      'records.jsonl',
    ])

    // 恢复到全新独立安装（新钥匙串根密钥与实例标识）。
    const targetFx = fixture('nioma-append-restore-')
    const restored = restoreEncryptedAppendBackup({
      backupFile,
      passphrase: 'synthetic-append-pass-2026',
      targetFilePath: targetFx.filePath,
      sessionId: 's0001',
      provider: targetFx.provider,
    })
    expect(restored.recordCount).toBe(25)
    expect(targetFx.provider.describe().instanceId).not.toBe(fx.provider.describe().instanceId)
    const restoredLog = openLog(targetFx)
    expect(restoredLog.info.recordCount).toBe(25)
    expect(restoredLog.readLatest(25).map((item) => item.record)).toEqual(logRecords)
    // 无明文临时文件残留（仅加密主文件/索引/锁目录）。
    const restoredDir = join(targetFx.dataDir, 'sessions', 's0001')
    const entries = readdirSync(restoredDir).filter((n) => !n.endsWith('.lock')).sort()
    expect(entries).toEqual(['events.append.enc', 'events.append.enc.idx'])
    // E20 恢复后继续追加。
    restoredLog.append(record(25))
    restoredLog.append(record(26))
    expect(restoredLog.info.recordCount).toBe(27)
    expect(restoredLog.readRecord(26)).toEqual(record(26))
    restoredLog.close()
    // 目标已存在时拒绝覆盖。
    expect(() =>
      restoreEncryptedAppendBackup({
        backupFile,
        passphrase: 'synthetic-append-pass-2026',
        targetFilePath: targetFx.filePath,
        sessionId: 's0001',
        provider: targetFx.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'RESTORE_CONFLICT' }))
  })

  it('E21 中文、Emoji、换行与特殊字符原样保存', () => {
    const fx = fixture()
    const log = openLog(fx)
    const tricky = {
      id: 'unicode-1',
      sessionId: 's0001',
      type: 'message',
      text: '中文🙂🚀👨‍👩‍👧‍👦 换行\n第二行\r\n制表\t 引号"\' <>&\\ 反斜杠 / 路径',
      nested: { array: ['中文', 'emoji🎉', { deep: '值' }] },
      timestamp: 1_700_000_000_000,
    }
    log.append(tricky)
    expect(log.readRecord(0)).toEqual(tricky)
    log.close()
    const reopened = openLog(fx)
    expect(reopened.readRecord(0)).toEqual(tricky)
    reopened.close()
  })

  it('E22 大型 Markdown 与代码记录', () => {
    const fx = fixture()
    const log = openLog(fx)
    const markdown = `# 标题\n\n${'```ts\nexport const x = 1\n```\n\n'.repeat(4000)}`
    const code = `function compute(value: number) {\n${'  const step = value + 1\n'.repeat(5000)}  return value\n}`
    const records = [
      { id: 'md-1', sessionId: 's0001', type: 'assistant', text: markdown },
      { id: 'code-1', sessionId: 's0001', type: 'tool_result', output: code, toolCallId: 'call-big' },
    ]
    for (const rec of records) log.append(rec)
    expect(readFileSync(fx.filePath).length).toBeGreaterThan(markdown.length)
    expect(log.readRecord(0)).toEqual(records[0])
    expect(log.readRecord(1)).toEqual(records[1])
    log.close()
  })

  it('E23 工具调用与结果配对保留', () => {
    const fx = fixture()
    const log = openLog(fx)
    const call = {
      id: 'call-1',
      sessionId: 's0001',
      type: 'tool_call',
      toolCallId: 'tc-1',
      name: 'write',
      input: { path: 'a.ts', content: 'x' },
      timestamp: 100,
    }
    const result = {
      id: 'result-1',
      sessionId: 's0001',
      type: 'tool_result',
      toolCallId: 'tc-1',
      output: 'ok',
      isError: false,
      timestamp: 101,
    }
    const call2 = { ...call, id: 'call-2', toolCallId: 'tc-2', timestamp: 102 }
    const result2 = { ...result, id: 'result-2', toolCallId: 'tc-2', timestamp: 103 }
    for (const r of [call, result, call2, result2]) log.append(r)
    const read = log.readLatest(10).map((item) => item.record as Record<string, unknown>)
    const calls = read.filter((r) => r.type === 'tool_call')
    const results = read.filter((r) => r.type === 'tool_result')
    expect(calls).toHaveLength(2)
    expect(results).toHaveLength(2)
    for (const c of calls) {
      expect(results.some((r) => r.toolCallId === c.toolCallId)).toBe(true)
    }
    expect(read.map((r) => r.id)).toEqual(['call-1', 'result-1', 'call-2', 'result-2'])
    log.close()
  })

  it('E24 从加密权威数据重建搜索索引数据（仅解密所需记录，不落明文）', () => {
    const fx = fixture()
    const log = openLog(fx, 's0001', { syncMode: 'close' })
    for (let i = 0; i < 120; i += 1) {
      log.append({
        id: `doc-${i}`,
        sessionId: 's0001',
        type: i % 10 === 0 ? 'tool_result' : 'message',
        role: i % 2 === 0 ? 'user' : 'assistant',
        text:
          i % 10 === 0
            ? `工具输出：构建日志关键字 BUILD_TARGET_${i}`
            : `普通消息 ${i} ${i % 7 === 0 ? '搜索关键字 ALPHA_NEEDLE' : ''}`,
        timestamp: 1_700_000_000_000 + i,
      })
    }
    log.close()
    const reopened = openLog(fx)
    const docs = buildSearchDocumentsFromAppendLog(reopened)
    expect(docs).toHaveLength(120)
    const hits = docs.filter((doc) => doc.text.includes('ALPHA_NEEDLE'))
    expect(hits.length).toBeGreaterThan(10)
    const toolHits = docs.filter((doc) => doc.text.includes('BUILD_TARGET_'))
    expect(toolHits).toHaveLength(12)
    expect(toolHits.every((doc) => doc.type === 'tool_result')).toBe(true)
    expect(docs.every((doc) => doc.sessionId === 's0001')).toBe(true)
    expect(docs[0]!.id).toBe('doc-0')
    // 搜索重建不创建任何明文临时文件。
    const dirEntries = readdirSync(join(fx.dataDir, 'sessions', 's0001'))
    expect(dirEntries.filter((n) => !n.endsWith('.lock')).sort()).toEqual([
      'events.append.enc',
      'events.append.enc.idx',
    ])
    reopened.close()
  })
})
