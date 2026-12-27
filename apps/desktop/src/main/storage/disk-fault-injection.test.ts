import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'

/**
 * 第二十一轮 P1：可控磁盘故障注入（ENOSPC / EACCES / EIO / 短写 / fsync / rename /
 * 临时文件 / checkpoint / marker / spool）。不真实填满磁盘：通过包装 node:fs
 * 底层调用在指定路径/时机注入故障，验证不误报成功、不覆盖已有有效数据、不降级明文、
 * 不无限重试或无限增长，并在故障解除后可恢复。
 */

const fault = vi.hoisted(() => {
  type Rule = {
    op: string
    contains?: string
    kind: 'throw' | 'short' | 'zero'
    code?: string
    max?: number
    times: number
  }
  const rules: Rule[] = []
  return {
    rules,
    arm(rule: Omit<Rule, 'times'> & { times?: number }) {
      rules.push({ times: 1, ...rule })
    },
    clear() {
      rules.length = 0
    },
    take(op: string, target: string): Rule | null {
      for (let i = 0; i < rules.length; i += 1) {
        const r = rules[i]!
        if (r.op !== op) continue
        if (r.contains && !target.includes(r.contains)) continue
        r.times -= 1
        if (r.times <= 0) rules.splice(i, 1)
        return r
      }
      return null
    },
  }
})

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: injected fault`) as NodeJS.ErrnoException
  error.code = code
  return error
}

function targetOf(value: unknown): string {
  return typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const wrapSync = <T extends (...args: any[]) => any>(op: string, fn: T): T =>
    ((...args: any[]) => {
      const rule = fault.take(op, targetOf(args[0]) + '|' + targetOf(args[1]))
      if (rule?.kind === 'throw') throw errno(rule.code ?? 'EIO')
      return fn(...args)
    }) as T
  return {
    ...actual,
    openSync: wrapSync('openSync', actual.openSync),
    fsyncSync: wrapSync('fsyncSync', actual.fsyncSync),
    renameSync: wrapSync('renameSync', actual.renameSync),
    writeFileSync: wrapSync('writeFileSync', actual.writeFileSync),
    appendFileSync: wrapSync('appendFileSync', actual.appendFileSync),
    writeSync: ((...args: any[]) => {
      const rule = fault.take('writeSync', 'writeSync')
      if (rule?.kind === 'throw') throw errno(rule.code ?? 'EIO')
      if (rule?.kind === 'zero') return 0
      if (rule?.kind === 'short') {
        // 只写入部分字节，模拟短写
        const [fd, buffer, offset, length, position] = args
        const limited = Math.max(1, Math.min(Number(length), rule.max ?? 3))
        return actual.writeSync(fd, buffer, offset, limited, position)
      }
      return (actual.writeSync as (...a: any[]) => number)(...args)
    }) as typeof actual.writeSync,
    appendFile: (async (...args: any[]) => {
      const rule = fault.take('appendFile', targetOf(args[0]))
      if (rule?.kind === 'throw') throw errno(rule.code ?? 'EIO')
      return (actual.appendFile as unknown as (...a: any[]) => Promise<void>)(...args)
    }) as unknown as typeof actual.appendFile,
    writeFile: (async (...args: any[]) => {
      const rule = fault.take('writeFile', targetOf(args[0]))
      if (rule?.kind === 'throw') throw errno(rule.code ?? 'EIO')
      return (actual.writeFile as unknown as (...a: any[]) => Promise<void>)(...args)
    }) as unknown as typeof actual.writeFile,
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const wrap = (op: string, fn: (...args: any[]) => Promise<unknown>) =>
    (async (...args: any[]) => {
      const rule = fault.take(op, targetOf(args[0]))
      if (rule?.kind === 'throw') throw errno(rule.code ?? 'EIO')
      return fn(...args)
    }) as never
  return {
    ...actual,
    appendFile: wrap('appendFile', actual.appendFile as never),
    writeFile: wrap('writeFile', actual.writeFile as never),
  }
})

const { writeFileAtomicDurable } = await import('./prototype/durable-fs')
const { EncryptedStore } = await import('./prototype/encrypted-store')
const { EncryptedAppendLog } = await import('./prototype/encrypted-append-store')
const { FileKeyProvider, MockSystemKeyring } = await import('./prototype/key-provider')
const { createInitialStorageState } = await import('./prototype/storage-state')
const { createEncryptedExperimentStorage } = await import('./encrypted-experiment')
const { createRuntimeEventSpoolCipher } = await import('./runtime-spool-encryption')
const { RuntimeEventQueue } = await import('../services/runtime-event-queue')
const { SessionTaskStore } = await import('../services/session-task-store')
const { AnalysisStore } = await import('../services/analysis-store')

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-fault-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  fault.clear()
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function listTmp(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...listTmp(p))
    else if (name.endsWith('.tmp')) out.push(p)
  }
  return out
}

function encryptedWorld() {
  const home = tempDir()
  const rootDir = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring('fault-acct', randomBytes(32))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'fault-test',
  })
  createInitialStorageState({ rootDir, installationId: provider.instanceId })
  const bundle = createEncryptedExperimentStorage({ rootDir, provider })
  return { home, rootDir, keyring, provider, bundle }
}

function toolEvent(sessionId: string, id: string): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.tool',
    sessionId,
    runId: 'r1',
    step: { id, name: 'read', input: {}, status: 'ok' },
  }
}

describe('磁盘故障注入（第二十一轮）', () => {
  it('durable-fs：rename/fsync/短写/零写/临时文件失败均不破坏原文件且清理临时文件', async () => {
    const dir = tempDir()
    const target = join(dir, 'state', 'data.json')
    writeFileAtomicDurable(target, '{"v":1}\n')
    expect(readFileSync(target, 'utf8')).toBe('{"v":1}\n')

    // rename ENOSPC
    fault.arm({ op: 'renameSync', contains: 'data.json', kind: 'throw', code: 'ENOSPC' })
    expect(() => writeFileAtomicDurable(target, '{"v":2}\n')).toThrow()
    expect(readFileSync(target, 'utf8')).toBe('{"v":1}\n')
    expect(listTmp(dir)).toEqual([])

    // fsync EIO
    fault.arm({ op: 'fsyncSync', kind: 'throw', code: 'EIO' })
    expect(() => writeFileAtomicDurable(target, '{"v":3}\n')).toThrow()
    expect(readFileSync(target, 'utf8')).toBe('{"v":1}\n')
    expect(listTmp(dir)).toEqual([])

    // 短写（每次最多 2 字节）：循环补齐完整内容，不丢字节
    fault.arm({ op: 'writeSync', kind: 'short', max: 2, times: 100 })
    writeFileAtomicDurable(target, '{"v":4,"long":"abcdefghij"}\n')
    expect(readFileSync(target, 'utf8')).toBe('{"v":4,"long":"abcdefghij"}\n')

    // 零写：显式 EIO 失败而不是无限循环
    fault.rules.length = 0
    fault.arm({ op: 'writeSync', kind: 'zero' })
    expect(() => writeFileAtomicDurable(target, '{"v":5}\n')).toThrow(/短写/)
    expect(readFileSync(target, 'utf8')).toBe('{"v":4,"long":"abcdefghij"}\n')
    expect(listTmp(dir)).toEqual([])

    // 临时文件写入 ENOSPC
    fault.arm({ op: 'openSync', contains: '.tmp', kind: 'throw', code: 'ENOSPC' })
    expect(() => writeFileAtomicDurable(target, '{"v":6}\n')).toThrow()
    expect(readFileSync(target, 'utf8')).toBe('{"v":4,"long":"abcdefghij"}\n')
  })

  it('长期记忆/tasks/analysis：ENOSPC/EIO/rename 失败显式报错、原数据保留、不降级明文', () => {
    const w = encryptedWorld()
    const memory = w.bundle.memoryStoreFactory(w.home)
    memory.add({ text: 'FAULT_MEM_1' })
    const memoryFile = join(w.rootDir, 'memory', 'memory.json.enc')
    const memoryBefore = readFileSync(memoryFile)
    fault.arm({ op: 'renameSync', contains: 'memory.json.enc', kind: 'throw', code: 'ENOSPC' })
    expect(() => memory.add({ text: 'FAULT_MEM_2' })).toThrow()
    expect(readFileSync(memoryFile).equals(memoryBefore)).toBe(true)
    expect(listTmp(w.rootDir)).toEqual([])
    const reopenedMemory = w.bundle.memoryStoreFactory(w.home)
    expect(reopenedMemory.all().map((m) => m.text)).toEqual(['FAULT_MEM_1'])

    const tasks = w.bundle.taskStoreFactory()
    const first = tasks.plan('s1', ['FAULT_TASK_1'])
    const taskFile = join(w.rootDir, 'tasks', 's1.json.enc')
    const taskBefore = readFileSync(taskFile)
    fault.arm({ op: 'fsyncSync', kind: 'throw', code: 'EIO' })
    expect(() => tasks.plan('s1', ['FAULT_TASK_2'])).toThrow()
    expect(readFileSync(taskFile).equals(taskBefore)).toBe(true)
    expect(listTmp(w.rootDir)).toEqual([])
    expect(new SessionTaskStore(join(w.rootDir, 'tasks'), { persistence: w.bundle.taskPersistence }).list('s1')[0]?.id).toBe(
      first[0]!.id,
    )

    const analysis = w.bundle.analysisStoreFactory()
    const base = {
      sessionId: 's1',
      stage: 'analyzing',
      requirement: 'FAULT_ANALYSIS_1',
      expertIds: [],
      proposals: [],
      versions: [],
      rounds: 0,
      createdAt: 1,
      updatedAt: 1,
    } as const
    analysis.save(base as never)
    const analysisFile = join(w.rootDir, 'analysis', 's1.json.enc')
    const analysisBefore = readFileSync(analysisFile)
    fault.arm({ op: 'writeSync', kind: 'zero' })
    expect(() => analysis.save({ ...base, requirement: 'FAULT_ANALYSIS_2' } as never)).toThrow()
    expect(readFileSync(analysisFile).equals(analysisBefore)).toBe(true)
    expect(listTmp(w.rootDir)).toEqual([])
    expect(
      new AnalysisStore(join(w.rootDir, 'analysis'), { persistence: w.bundle.analysisPersistence }).get('s1')
        ?.requirement,
    ).toBe('FAULT_ANALYSIS_1')
    // 不产生明文回退文件
    expect(existsSync(join(w.rootDir, 'memory', 'memory.json'))).toBe(false)
    expect(existsSync(join(w.rootDir, 'tasks', 's1.json'))).toBe(false)
  })

  it('会话事件/Pi 共享追加日志：ENOSPC/EIO 写失败不报告成功，已确认记录保留并可恢复', () => {
    const w = encryptedWorld()
    const filePath = join(w.rootDir, 'sessions', 's1', 'events.append.enc')
    const log = EncryptedAppendLog.open({
      filePath,
      sessionId: 's1',
      provider: w.provider,
      syncMode: 'each',
    })
    log.append({ sessionId: 's1', text: 'LOG_CONFIRMED_1' })

    fault.arm({ op: 'writeSync', kind: 'throw', code: 'ENOSPC' })
    expect(() => log.append({ sessionId: 's1', text: 'LOG_UNCONFIRMED' })).toThrow()
    fault.arm({ op: 'fsyncSync', kind: 'throw', code: 'EIO' })
    expect(() => log.append({ sessionId: 's1', text: 'LOG_UNCONFIRMED_2' })).toThrow()
    log.close()

    const reopened = EncryptedAppendLog.open({
      filePath,
      sessionId: 's1',
      provider: w.provider,
      syncMode: 'each',
      create: false,
    })
    const kept = reopened.readRange(0, reopened.info.recordCount).map((r) => (r.record as { text?: string }).text)
    expect(kept).toContain('LOG_CONFIRMED_1')
    expect(kept).not.toContain('LOG_UNCONFIRMED')
    expect(kept).not.toContain('LOG_UNCONFIRMED_2')
    // 故障解除后继续写入并读回
    reopened.append({ sessionId: 's1', text: 'LOG_AFTER_RECOVER' })
    const all = reopened.readRange(0, reopened.info.recordCount).map((r) => (r.record as { text?: string }).text)
    expect(all).toContain('LOG_AFTER_RECOVER')
    reopened.close()
  })

  it('加密 spool：同步/异步写入 ENOSPC/EACCES/EIO 退回有界内存，不产生明文也不误报成功', async () => {
    const dir = tempDir()
    const keyring = new MockSystemKeyring('spool-fault', randomBytes(32))
    const provider = new FileKeyProvider({ dataDir: join(dir, 'keys'), keyring, namespace: 'spool-fault' })
    const spoolPath = join(dir, 'spool', 'events.spool.enc')
    const cipher = createRuntimeEventSpoolCipher(provider)
    const queue = new RuntimeEventQueue({ limit: 4, spoolPath, spoolCipher: cipher, writeMode: 'sync', bootId: 'b1' })
    fault.arm({ op: 'appendFileSync', kind: 'throw', code: 'ENOSPC', times: 20 })
    for (let i = 0; i < 12; i += 1) queue.push(toolEvent('s1', `e${i}`))
    expect(queue.statsSnapshot().spoolWriteFailures).toBeGreaterThan(0)
    expect(existsSync(spoolPath)).toBe(false)
    expect(queue.drain().map((e) => (e.type === 'run.tool' ? e.step.id : ''))).toEqual(
      Array.from({ length: 12 }, (_, i) => `e${i}`),
    )

    const asyncQueue = new RuntimeEventQueue({
      limit: 4,
      spoolPath,
      spoolCipher: cipher,
      writeMode: 'async',
      bootId: 'b2',
    })
    fault.arm({ op: 'appendFile', kind: 'throw', code: 'EIO', times: 20 })
    for (let i = 0; i < 12; i += 1) asyncQueue.push(toolEvent('s1', `a${i}`))
    await new Promise((r) => setTimeout(r, 30))
    expect(asyncQueue.statsSnapshot().spoolWriteFailures).toBeGreaterThan(0)
    expect(existsSync(spoolPath)).toBe(false)
    expect((await asyncQueue.drainAsync()).map((e) => (e.type === 'run.tool' ? e.step.id : ''))).toEqual(
      Array.from({ length: 12 }, (_, i) => `a${i}`),
    )
    // 故障解除后可正常写加密 spool
    fault.clear()
    for (let i = 0; i < 12; i += 1) asyncQueue.push(toolEvent('s1', `b${i}`))
    await new Promise((r) => setTimeout(r, 30))
    expect(existsSync(spoolPath)).toBe(true)
    expect(readFileSync(spoolPath, 'utf8')).not.toContain('"step"')
    await asyncQueue.drainAsync()
  })

  it('marker/元数据状态更新失败：显式报错且不覆盖已写入的有效元数据', () => {
    const w = encryptedWorld()
    const meta = JSON.stringify({ projects: [], sessions: [] })
    w.bundle.metaPersistence.write(meta)
    const metaFile = join(w.rootDir, 'meta', 'projects.json.enc')
    const before = readFileSync(metaFile)
    // 先把 initialized 标记写入，模拟已初始化后的状态文件更新失败
    const nextMeta = JSON.stringify({ projects: [{ id: 'p1' }], sessions: [] })
    fault.arm({ op: 'renameSync', contains: 'projects.json.enc', kind: 'throw', code: 'EACCES' })
    expect(() => w.bundle.metaPersistence.write(nextMeta)).toThrow()
    expect(readFileSync(metaFile).equals(before)).toBe(true)
    expect(listTmp(w.rootDir)).toEqual([])
    // 故障解除后可继续写入
    w.bundle.metaPersistence.write(nextMeta)
    expect(w.bundle.metaPersistence.readState!().kind).toBe('ok')

    // 加密存储写入临时文件失败（EACCES）也不留下明文
    const store = new EncryptedStore({ dir: join(w.rootDir, 'tmp-test'), provider: w.provider, purpose: 'fault-other' })
    w.provider.getOrCreateKey('fault-other', { create: true })
    fault.arm({ op: 'openSync', contains: '.tmp', kind: 'throw', code: 'EACCES' })
    expect(() => store.writeJson('x.json.enc', { secret: 'NO_PLAINTEXT_TMP' })).toThrow()
    expect(existsSync(join(w.rootDir, 'tmp-test', 'x.json.enc'))).toBe(false)
    expect(listTmp(w.rootDir)).toEqual([])
  })
})
