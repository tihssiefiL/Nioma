import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EncryptedAppendLog, AppendLogError } from './encrypted-append-store'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import { fixturePath, parseFixtureJson, runFixtureSync, resolveFixtureRuntime, spawnFixture } from './fixture-runtime'
import { acquireOwnershipLock, OwnershipLockError, inspectOwnershipLock } from './lock-ownership'

/**
 * W1–W14：加密追加日志锁所有权与并发一致性（W15 十万条压力由
 * scripts/benchmark-storage-append.ts 记录，见 round18 评测产物）。
 */

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-lock-'))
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

interface Fx {
  dataDir: string
  filePath: string
  keyringAccount: string
  rootKey: Buffer
  keyring: MockSystemKeyring
  provider: FileKeyProvider
}
function fixture(): Fx {
  const dataDir = tempDir()
  const rootKey = randomBytes(32)
  const keyringAccount = 'lock-acct'
  const keyring = new MockSystemKeyring(keyringAccount, rootKey)
  return {
    dataDir,
    filePath: join(dataDir, 'sessions', 's1', 'events.append.enc'),
    keyringAccount,
    rootKey,
    keyring,
    provider: new FileKeyProvider({ dataDir, keyring }),
  }
}
function open(fx: Fx, extra: Record<string, unknown> = {}): EncryptedAppendLog {
  return EncryptedAppendLog.open({
    filePath: fx.filePath,
    sessionId: 's1',
    provider: fx.provider,
    ...extra,
  })
}
function childArgs(fx: Fx, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dataDir: fx.dataDir,
    filePath: fx.filePath,
    sessionId: 's1',
    keyringAccount: fx.keyringAccount,
    rootKeyHex: fx.rootKey.toString('hex'),
    ...extra,
  }
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
async function waitFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path) && Date.now() < deadline) await sleep(10)
  expect(existsSync(path)).toBe(true)
}
function lockPath(fx: Fx): string {
  return `${fx.filePath}.lock`
}
function lockInfo(fx: Fx): { pid: number; token: string; acquiredAt: number } {
  return JSON.parse(readFileSync(lockPath(fx), 'utf8')) as {
    pid: number
    token: string
    acquiredAt: number
  }
}
function backdateLock(fx: Fx, payload?: Record<string, unknown>): void {
  const info = lockInfo(fx)
  writeFileSync(
    lockPath(fx),
    JSON.stringify({ ...info, acquiredAt: Date.now() - 600_000, ...(payload ?? {}) }),
  )
}

describe('W1–W4 活跃持锁者不能被超时抢占', () => {
  it('W1 两个进程同时打开同一加密日志：只允许一个写入者', async () => {
    const fx = fixture()
    open(fx).close()
    const dir = fx.dataDir
    const start = join(dir, 'start')
    const go = join(dir, 'go')
    const result = await Promise.all(
      ['a', 'b'].map(async (name) => {
        const child = runLockChildAsync(fx, {
          waitBeforeOpen: { readyFile: join(dir, `ready-${name}`), startFile: start },
          records: [{ msg: name }],
          // 成功拿到锁的进程保持打开，直到父进程放行，确保另一进程在持锁窗口内尝试。
          holdAfterOpen: { readyFile: join(dir, `held-${name}`), goFile: go },
        })
        return { name, child }
      }),
    )
    await waitFile(join(dir, 'ready-a'))
    await waitFile(join(dir, 'ready-b'))
    writeFileSync(start, 'go')
    const deadline = Date.now() + 10_000
    while (
      !existsSync(join(dir, 'held-a')) &&
      !existsSync(join(dir, 'held-b')) &&
      Date.now() < deadline
    ) {
      await sleep(10)
    }
    expect(existsSync(join(dir, 'held-a')) || existsSync(join(dir, 'held-b'))).toBe(true)
    // 给失败方足够时间观察到 LOCKED 并退出。
    await sleep(250)
    writeFileSync(go, 'go')
    const outputs = await Promise.all(result.map(async (r) => ({ name: r.name, out: await r.child })))
    const ok = outputs.filter((o) => o.out.ok === true)
    const locked = outputs.filter((o) => o.out.ok === false)
    expect(ok).toHaveLength(1)
    expect(locked).toHaveLength(1)
    expect((locked[0]!.out.error as { code: string }).code).toBe('LOCKED')
    const reopened = open(fx, { access: 'read' })
    expect(reopened.info.recordCount).toBe(1)
    reopened.close()
  })

  it('W2 A 持锁超过默认 60 秒阈值，B 尝试写入被拒绝而非抢占', async () => {
    const fx = fixture()
    const ready = join(fx.dataDir, 'ready')
    const go = join(fx.dataDir, 'go')
    const childPromise = runLockChildAsync(fx, {
      records: [{ msg: '0' }],
      holdAfterOpen: { readyFile: ready, goFile: go },
      appendAfterGo: [{ msg: 'A' }],
      close: false,
      extra: { syncMode: 'each' },
    })
    await waitFile(ready)
    backdateLock(fx, { acquiredAt: Date.now() - 120_000 })
    expect(() => open(fx)).toThrowError(
      expect.objectContaining({ code: 'LOCKED' }),
    )
    writeFileSync(go, 'go')
    const out = await childPromise
    expect(out.ok).toBe(true)
    const reopened = open(fx)
    expect(reopened.readRecord(0)).toMatchObject({ msg: '0' })
    expect(reopened.readRecord(1)).toMatchObject({ msg: 'A' })
    reopened.close()
  })

  it('W3 A 长时间空闲仍然存活：其他写入者只能得到明确 LOCKED', async () => {
    const fx = fixture()
    const ready = join(fx.dataDir, 'ready')
    const go = join(fx.dataDir, 'go')
    const childPromise = runLockChildAsync(fx, {
      records: [{ msg: 'idle-owner' }],
      holdAfterOpen: { readyFile: ready, goFile: go },
    })
    await waitFile(ready)
    backdateLock(fx)
    for (let i = 0; i < 3; i += 1) {
      expect(() => open(fx)).toThrowError(expect.objectContaining({ code: 'LOCKED' }))
    }
    expect(existsSync(lockPath(fx))).toBe(true)
    expect(lockInfo(fx).pid).not.toBe(process.pid)
    writeFileSync(go, 'go')
    expect((await childPromise).ok).toBe(true)
    const reopened = open(fx, { access: 'read' })
    expect(reopened.info.recordCount).toBe(1)
    reopened.close()
  })

  it('W4 A 持续追加期间 B 尝试打开被拒绝，A 完成后记录全部保留', async () => {
    const fx = fixture()
    const records = Array.from({ length: 40 }, (_, i) => ({ msg: `r${i}` }))
    const ready = join(fx.dataDir, 'ready')
    const go = join(fx.dataDir, 'go')
    const childPromise = runLockChildAsync(fx, {
      records,
      holdAfterOpen: { readyFile: ready, goFile: go },
    })
    await waitFile(ready)
    for (let i = 0; i < 5; i += 1) {
      expect(() => open(fx)).toThrowError(expect.objectContaining({ code: 'LOCKED' }))
    }
    writeFileSync(go, 'go')
    expect((await childPromise).ok).toBe(true)
    const reopened = open(fx, { access: 'read' })
    expect(reopened.info.recordCount).toBe(40)
    expect(reopened.readRecord(39)).toMatchObject({ msg: 'r39' })
    reopened.close()
  }, 20_000)
})

describe('W5–W10 恢复、所有权丢失、损坏锁与文件替换', () => {
  it('W5 A 进程异常退出后 B 安全恢复并继续追加，无记录丢失或重复', () => {
    const fx = fixture()
    const crash = runFixtureSync(fixturePath('append-child.ts'), [
      childArgs(fx, { records: [{ msg: '0' }, { msg: '1' }], exitAfter: 1 }),
    ])
    expect(crash.status).toBe(70)
    expect(existsSync(lockPath(fx))).toBe(true)
    expect(existsSync(fx.filePath)).toBe(true)
    const recovered = open(fx)
    expect(recovered.info.recordCount).toBe(1)
    recovered.append({ msg: '2' })
    recovered.close()
    const reopened = open(fx, { access: 'read' })
    expect(reopened.readRecord(0)).toMatchObject({ msg: '0' })
    expect(reopened.readRecord(1)).toMatchObject({ msg: '2' })
    expect(reopened.info.recordCount).toBe(2)
    reopened.close()
  })

  it('W6 A 失去锁后继续追加：旧实例明确拒绝，B 的记录不被覆盖', async () => {
    const fx = fixture()
    const ready = join(fx.dataDir, 'ready')
    const go = join(fx.dataDir, 'go')
    const childPromise = runLockChildAsync(fx, {
      records: [{ msg: '0' }],
      holdAfterOpen: { readyFile: ready, goFile: go },
      appendAfterGo: [{ msg: 'A-stale' }],
    })
    await waitFile(ready)
    // 模拟锁文件被外部移除（旧实例仍在运行）后新实例取得所有权。
    rmSync(lockPath(fx))
    const b = open(fx)
    b.append({ msg: 'B' })
    b.close()
    writeFileSync(go, 'go')
    const out = await childPromise
    expect(out.ok).toBe(false)
    expect((out.error as { code: string }).code).toBe('OWNERSHIP_LOST')
    const reopened = open(fx, { access: 'read' })
    expect(reopened.info.recordCount).toBe(2)
    expect(reopened.readRecord(0)).toMatchObject({ msg: '0' })
    expect(reopened.readRecord(1)).toMatchObject({ msg: 'B' })
    reopened.close()
  })

  it('W7 锁文件被替换后旧实例关闭：不得删除新锁，追加被拒绝', async () => {
    const fx = fixture()
    const ready = join(fx.dataDir, 'ready')
    const go = join(fx.dataDir, 'go')
    const childPromise = runLockChildAsync(fx, {
      records: [{ msg: '0' }],
      holdAfterOpen: { readyFile: ready, goFile: go },
      appendAfterGo: [{ msg: 'stale' }],
    })
    await waitFile(ready)
    rmSync(lockPath(fx))
    const replacement = JSON.stringify({
      pid: process.pid,
      token: 'replacement-token-123456',
      acquiredAt: Date.now(),
      purpose: 'test-replacement',
    })
    writeFileSync(lockPath(fx), replacement)
    writeFileSync(go, 'go')
    const out = await childPromise
    expect(out.ok).toBe(false)
    expect((out.error as { code: string }).code).toBe('OWNERSHIP_LOST')
    // 旧实例关闭/失败路径不能误删替换后的新锁。
    expect(existsSync(lockPath(fx))).toBe(true)
    expect(readFileSync(lockPath(fx), 'utf8')).toBe(replacement)
    rmSync(lockPath(fx))
  })

  it('W8 锁文件损坏：宽限期内拒绝，过期后保守恢复', () => {
    const fx = fixture()
    open(fx).close()
    writeFileSync(lockPath(fx), '{not-valid-json')
    expect(() =>
      EncryptedAppendLog.open({
        filePath: fx.filePath,
        sessionId: 's1',
        provider: fx.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'LOCKED' }))
    const old = new Date(Date.now() - 60_000)
    utimesSync(lockPath(fx), old, old)
    const recovered = open(fx)
    recovered.append({ msg: 'after-corrupt' })
    recovered.close()
    const reopened = open(fx, { access: 'read' })
    expect(reopened.info.recordCount).toBe(1)
    reopened.close()
  })

  it('W9 PID 状态未知 / 权限不足 / PID 重用：保守不抢占，仅确认死亡可回收', () => {
    const dir = tempDir()
    const path = join(dir, 'x.lock')
    const now = Date.now()
    writeFileSync(
      path,
      JSON.stringify({ pid: 424242, token: 'token-abcdefgh', acquiredAt: 1, processStartMs: now }),
    )
    for (const state of ['unknown', 'permission-denied', 'alive'] as const) {
      expect(() =>
        acquireOwnershipLock(path, {
          purpose: 'test',
          probeProcess: () => ({ state, startedAt: now }),
        }),
      ).toThrowError(OwnershipLockError)
      expect(existsSync(path)).toBe(true)
    }
    // 状态未知不能因为 acquiredAt 很旧而被回收。
    expect(() =>
      acquireOwnershipLock(path, { purpose: 'test', probeProcess: () => ({ state: 'unknown' }) }),
    ).toThrowError(OwnershipLockError)
    // PID 被新进程重用（启动时间不匹配）→ 可安全回收。
    const reclaimed = acquireOwnershipLock(path, {
      purpose: 'test',
      probeProcess: () => ({ state: 'alive', startedAt: now - 3_600_000 }),
    })
    expect(reclaimed.token).not.toBe('token-abcdefgh')
    expect(reclaimed.release()).toBe(true)
    expect(existsSync(path)).toBe(false)
    // 明确死亡 → 可回收。
    writeFileSync(
      path,
      JSON.stringify({ pid: 424242, token: 'token-abcdefgh', acquiredAt: 1 }),
    )
    const dead = acquireOwnershipLock(path, {
      purpose: 'test',
      probeProcess: () => ({ state: 'dead' }),
    })
    expect(dead.token).not.toBe('token-abcdefgh')
    dead.release()
  })

  it('W10 日志文件被重命名或替换：旧实例拒绝按过期文件位置写入', () => {
    const fx = fixture()
    const log = open(fx)
    log.append({ msg: '0' })
    const aside = `${fx.filePath}.aside`
    renameSync(fx.filePath, aside)
    expect(() => log.append({ msg: '1' })).toThrowError(
      expect.objectContaining({ code: 'OWNERSHIP_LOST' }),
    )
    // 用副本替换回原路径（新 inode）也必须被识别。
    copyFileSync(aside, fx.filePath)
    expect(() => log.append({ msg: '1' })).toThrowError(
      expect.objectContaining({ code: 'OWNERSHIP_LOST' }),
    )
    log.close()
    rmSync(fx.filePath)
    renameSync(aside, fx.filePath)
    const reopened = open(fx, { access: 'read' })
    expect(reopened.info.recordCount).toBe(1)
    expect(reopened.readRecord(0)).toMatchObject({ msg: '0' })
    reopened.close()
  })
})

describe('W11–W14 索引一致性、交替写入与重复恢复', () => {
  it('W11 主日志与索引版本不一致：完整帧可重建，中间损坏明确报错', () => {
    const fx = fixture()
    const log = open(fx)
    for (let i = 0; i < 3; i += 1) log.append({ msg: `m${i}` })
    log.close()
    // 索引少一条（落后于主文件）：重开时补扫完整帧并重建索引。
    const idxStat = statSync(`${fx.filePath}.idx`)
    truncateSync(`${fx.filePath}.idx`, idxStat.size - 16)
    const repaired = open(fx)
    expect(repaired.info.recordCount).toBe(3)
    expect(repaired.readRecord(2)).toMatchObject({ msg: 'm2' })
    repaired.close()
    // 索引多出一条（领先主文件）：重建为真实 3 条。
    const stale = readFileSync(`${fx.filePath}.idx`)
    writeFileSync(
      `${fx.filePath}.idx`,
      Buffer.concat([stale, Buffer.alloc(16, 0xff)]),
    )
    const rebuilt = open(fx)
    expect(rebuilt.info.recordCount).toBe(3)
    rebuilt.close()
    // 主日志中间长度字段损坏：拒绝继续写入，不误当作空日志。
    const raw = readFileSync(fx.filePath)
    const corrupt = Buffer.from(raw)
    const firstFrameOffset = raw.indexOf(0x0a) + 1
    corrupt.writeUInt32BE(0xffffffff, firstFrameOffset)
    writeFileSync(fx.filePath, corrupt)
    // 只读打开扫描帧结构时立即暴露损坏；写打开在索引缺失重建时同样拒绝。
    expect(() => open(fx, { access: 'read' })).toThrowError(
      expect.objectContaining({ code: 'CORRUPT' }),
    )
    rmSync(`${fx.filePath}.idx`)
    expect(() =>
      EncryptedAppendLog.open({
        filePath: fx.filePath,
        sessionId: 's1',
        provider: fx.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'CORRUPT' }))
  })

  it('W12 两个进程交替进行大量追加：顺序与数量保持一致', () => {
    const fx = fixture()
    let expected: string[] = []
    for (let round = 0; round < 8; round += 1) {
      for (const who of ['A', 'B']) {
        const batch = Array.from({ length: 5 }, (_, i) => ({
          msg: `${who}-${round}-${i}`,
        }))
        const out = parseFixtureJson<{ ok: boolean; error?: { code: string } }>(
          runFixtureSync(fixturePath('append-lock-child.ts'), [childArgs(fx, { records: batch })]),
        )
        expect(out.ok).toBe(true)
        expected = expected.concat(batch.map((r) => r.msg))
      }
    }
    const reopened = open(fx, { access: 'read' })
    expect(reopened.info.recordCount).toBe(expected.length)
    const actual = reopened.readLatest(expected.length).map((item) => (item.record as { msg: string }).msg)
    expect(actual).toEqual(expected)
    reopened.close()
  }, 30_000)

  it('W13 关闭与追加：关闭后追加明确失败，重复关闭幂等，重开状态完整', () => {
    const fx = fixture()
    const log = open(fx)
    log.append({ msg: '0' })
    log.close()
    log.close()
    expect(() => log.append({ msg: '1' })).toThrowError(AppendLogError)
    const reopened = open(fx)
    expect(reopened.info.recordCount).toBe(1)
    reopened.append({ msg: '1' })
    reopened.close()
    const reader = open(fx, { access: 'read' })
    expect(reader.info.recordCount).toBe(2)
    expect(() => reader.append({ msg: 'readonly' })).toThrowError(AppendLogError)
    reader.close()
  })

  it('W14 异常退出后重复打开、修复残缺尾部与恢复：可反复安全继续', () => {
    const fx = fixture()
    for (let round = 0; round < 3; round += 1) {
      const crash = runFixtureSync(fixturePath('append-child.ts'), [
        childArgs(fx, {
          records: [{ msg: `r${round}-0` }, { msg: `r${round}-1` }],
          exitAfter: 2 + round * 3,
          partialTailBytes: 12,
        }),
      ])
      expect(crash.status).toBe(70)
      const log = open(fx)
      expect(log.info.incompleteTail).toBeDefined()
      expect(() => log.append({ msg: 'blocked' })).toThrowError(
        expect.objectContaining({ code: 'INCOMPLETE_TAIL' }),
      )
      const repair = log.repairIncompleteTail()
      expect(repair.truncatedBytes).toBe(12)
      log.append({ msg: `recovered-${round}` })
      log.close()
    }
    const reader = open(fx, { access: 'read' })
    expect(reader.info.recordCount).toBe(9)
    expect(reader.readRecord(8)).toMatchObject({ msg: 'recovered-2' })
    reader.close()
  }, 30_000)
})

function runLockChildAsync(
  fx: Fx,
  extra: Record<string, unknown>,
): Promise<{ ok: boolean; error?: { code: string; message?: string } }> {
  const { child } = spawnFixture(fixturePath('append-lock-child.ts'), [childArgs(fx, extra)])
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      try {
        resolve(JSON.parse(stdout) as { ok: boolean; error?: { code: string } })
      } catch {
        reject(
          new Error(
            `子进程输出不可解析 code=${String(code)} stderr=${stderr.slice(0, 1000)} stdout=${stdout.slice(0, 500)}`,
          ),
        )
      }
    })
  })
}

describe('锁工具诊断与迁移/恢复锁统一语义', () => {
  it('inspectOwnershipLock 区分不存在/损坏/存活/可回收', () => {
    const dir = tempDir()
    const path = join(dir, 'inspect.lock')
    expect(inspectOwnershipLock(path).present).toBe(false)
    writeFileSync(path, 'garbage')
    expect(inspectOwnershipLock(path).corrupt).toBe(true)
    writeFileSync(
      path,
      JSON.stringify({ pid: process.pid, token: 'own-token-1234', acquiredAt: Date.now() }),
    )
    const locked = inspectOwnershipLock(path)
    expect(locked.ownerState).toBe('alive')
    expect(locked.reclaimable).toBe(false)
    writeFileSync(
      path,
      JSON.stringify({ pid: 999999, token: 'dead-token-1234', acquiredAt: 1 }),
    )
    const dead = inspectOwnershipLock(path, () => ({ state: 'dead' }))
    expect(dead.reclaimable).toBe(true)
  })

  it('迁移锁：存活进程持锁超过阈值时第二个迁移明确失败，不抢占', async () => {
    const { StorageMigrator, writeSyntheticLegacyStorage } = await import('./index.ts')
    const dir = tempDir()
    const sourceDir = join(dir, 'legacy')
    writeSyntheticLegacyStorage(sourceDir, { sessions: 1, messagesPerSession: 2 })
    const rootKey = randomBytes(32)
    const keyring = new MockSystemKeyring('mig-acct', rootKey)
    const provider = new FileKeyProvider({ dataDir: dir, keyring })
    const encryptedRoot = join(dir, 'encrypted')
    const ready = join(dir, 'ready')
    const go = join(dir, 'go')
    // 子进程启动迁移并在准备阶段挂起，持锁超过阈值。
    const childPromise = runMigrationHoldChild(dir, sourceDir, encryptedRoot, keyring, rootKey, ready, go)
    await waitFile(ready)
    const lockPathMig = join(encryptedRoot, '.migration.lock')
    const raw = JSON.parse(readFileSync(lockPathMig, 'utf8')) as Record<string, unknown>
    writeFileSync(lockPathMig, JSON.stringify({ ...raw, acquiredAt: Date.now() - 120_000 }))
    const second = new StorageMigrator({
      sourceDir,
      encryptedRoot,
      provider,
      lockStaleMs: 0,
    })
    const secondResult = await second.run()
    expect(secondResult.state).toBe('failed')
    expect(secondResult.error?.code).toBe('LOCKED')
    writeFileSync(go, 'go')
    const out = await childPromise
    expect(out.ok).toBe(true)
    // 子进程退出后锁释放，后续迁移已完成。
    expect(existsSync(lockPathMig)).toBe(false)
  }, 20_000)
})

async function runMigrationHoldChild(
  dataDir: string,
  sourceDir: string,
  encryptedRoot: string,
  keyring: MockSystemKeyring,
  rootKey: Buffer,
  readyFile: string,
  goFile: string,
): Promise<{ ok: boolean }> {
  void keyring
  const { child } = spawnFixture(fixturePath('migration-hold-child.ts'), [
    dataDir,
    sourceDir,
    encryptedRoot,
    'mig-acct',
    rootKey.toString('hex'),
    readyFile,
    goFile,
  ])
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr?.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', reject)
    child.on('exit', () => {
      try {
        const parsed = JSON.parse(stdout) as { ok: boolean; error?: { code: string } }
        if (!parsed.ok && parsed.error) {
          reject(new Error(`migration child failed: ${parsed.error.code}`))
          return
        }
        resolve(parsed)
      } catch {
        reject(new Error(`migration child failed: ${stderr.slice(0, 1000)}`))
      }
    })
  })
}
