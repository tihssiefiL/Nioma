import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import {
  MIGRATION_STATE_VERSION,
  StorageMigrator,
  type MigrationErrorCode,
  type MigrationOptions,
} from './migration'
import {
  summarizeDirectory,
  writeSyntheticLegacyStorage,
  type StorageSummary,
} from './synthetic'

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-migration-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Fixture {
  dataDir: string
  sourceDir: string
  encryptedRoot: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  expected: StorageSummary
}

function fixture(sessions = 3, messagesPerSession = 6): Fixture {
  const dataDir = tempDir()
  const sourceDir = join(dataDir, 'legacy')
  const encryptedRoot = join(dataDir, 'encrypted')
  const expected = writeSyntheticLegacyStorage(sourceDir, { sessions, messagesPerSession })
  const keyring = new MockSystemKeyring('acct-a')
  const provider = new FileKeyProvider({ dataDir, keyring })
  return { dataDir, sourceDir, encryptedRoot, keyring, provider, expected }
}

function migrator(fx: Fixture, options: Partial<MigrationOptions> = {}): StorageMigrator {
  return new StorageMigrator({
    sourceDir: fx.sourceDir,
    encryptedRoot: fx.encryptedRoot,
    provider: fx.provider,
    ...options,
  })
}

describe('旧数据迁移与异常恢复原型（隔离合成数据）', () => {
  it('首次安装（无历史数据）：建立空加密结构并标记完成', async () => {
    const dataDir = tempDir()
    const sourceDir = join(dataDir, 'legacy')
    const encryptedRoot = join(dataDir, 'encrypted')
    const provider = new FileKeyProvider({
      dataDir,
      keyring: new MockSystemKeyring('acct-a'),
    })
    const result = await new StorageMigrator({ sourceDir, encryptedRoot, provider }).run()
    expect(result.state).toBe('completed')
    expect(result.active).toBe('encrypted')
    const state = new StorageMigrator({ sourceDir, encryptedRoot, provider }).inspect()
    expect(state?.plaintextBackup.retained).toBe(false)
    expect(migratorStateVersion(encryptedRoot)).toBe(MIGRATION_STATE_VERSION)
  })

  it('已有明文数据：加密迁移、逐项语义校验通过、原目录保持不变', async () => {
    const fx = fixture(4, 8)
    const before = summarizeDirectory(fx.sourceDir)
    expect(before).toEqual(fx.expected)
    const result = await migrator(fx).run()
    expect(result.state).toBe('completed')
    expect(result.active).toBe('encrypted')
    expect(result.summary).toEqual(before)

    // 原明文目录未被就地修改（可随时回退）。
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)

    // 加密代目录：只有密文，不含明文标记。
    const state = migrator(fx).inspect()!
    expect(state.plaintextBackup.retained).toBe(true)
    expect(state.error).toBeUndefined()
    expect(Object.keys(state.files).length).toBeGreaterThan(0)
    const stateRaw = readFileSync(join(fx.encryptedRoot, 'migration-state.json'), 'utf8')
    expect(stateRaw).not.toContain('中文消息')
    expect(stateRaw).not.toContain(fx.dataDir)

    // 通过加密存储读取数据：与原始明文完全一致。
    const store = migrator(fx).activeStore()
    const projects = store.readJson<{ sessions: Array<{ id: string }> }>('projects.json.enc')
    expect(projects.sessions).toHaveLength(4)
    const eventsText =
      store.readFileOrNull('sessions/s0001/events.jsonl.enc')?.toString('utf8') ?? ''
    const events = eventsText
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; text?: string })
    expect(events.some((event) => (event.text ?? '').includes('中文消息'))).toBe(true)
    const raw = readFileSync(
      join(fx.encryptedRoot, state.generation, 'sessions/s0001/events.jsonl.enc'),
      'utf8',
    )
    expect(raw).not.toContain('中文消息')
    expect(raw).not.toContain('合成工具输出')

    // 再次运行幂等：不重复迁移、不改变代目录。
    const again = await migrator(fx).run()
    expect(again.state).toBe('completed')
    expect(again.generation).toBe(state.generation)
    expect(again.summary).toBeUndefined()
  })

  it('源数据部分损坏：原样保留并记录损坏行，有效数据与总量不丢', async () => {
    const fx = fixture(2, 5)
    appendFileSync(join(fx.sourceDir, 'sessions/s0001/events.jsonl'), '{"broken":\n')
    appendFileSync(join(fx.sourceDir, 'usage-ledger.jsonl'), 'not-json-line\n')
    const before = summarizeDirectory(fx.sourceDir)
    expect(before.damagedLines).toBeGreaterThanOrEqual(2)
    const result = await migrator(fx).run()
    expect(result.state).toBe('completed')
    expect(result.summary).toEqual(before)
    const store = migrator(fx).activeStore()
    const raw = store.readFileOrNull('sessions/s0001/events.jsonl.enc')?.toString('utf8') ?? ''
    expect(raw).toContain('{"broken":')
  })

  it('数据量较大（60 会话 / 900 条消息）：完整性一致、耗时可用', { timeout: 120_000 }, async () => {
    const fx = fixture(60, 15)
    const before = summarizeDirectory(fx.sourceDir)
    const startedAt = Date.now()
    const result = await migrator(fx).run()
    const durationMs = Date.now() - startedAt
    expect(result.state).toBe('completed')
    expect(result.summary?.messages).toBe(900)
    expect(result.summary).toEqual(before)
    expect(durationMs).toBeLessThan(30000)
  })

  it('磁盘空间不足：失败且不触碰原始数据，空间恢复后重试成功', async () => {
    const fx = fixture(2, 4)
    const before = summarizeDirectory(fx.sourceDir)
    const failed = await migrator(fx, { availableDiskBytes: 1024 }).run()
    expect(failed.state).toBe('failed')
    expect(failed.error?.code).toBe('DISK_FULL')
    expect(failed.active).toBe('legacy')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    // 失败后用足够空间重试：从检查点继续并完成。
    const retried = await migrator(fx, { availableDiskBytes: 100 * 1024 * 1024 }).run()
    expect(retried.state).toBe('completed')
    expect(retried.summary).toEqual(before)
  })

  it('系统钥匙串不可用：失败但不生成密钥/不影响原文；解锁后继续完成', async () => {
    const fx = fixture(2, 4)
    const before = summarizeDirectory(fx.sourceDir)
    fx.keyring.setMode('denied')
    const failed = await migrator(fx).run()
    expect(failed.state).toBe('failed')
    expect(failed.error?.code).toBe('KEY_DENIED')
    expect(existsSync(join(fx.dataDir, 'prototype-keys.json'))).toBe(false)
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    expect(failed.active).toBe('legacy')

    fx.keyring.setMode('locked')
    const locked = await migrator(fx).run()
    expect(locked.state).toBe('failed')
    expect(locked.error?.code).toBe('KEY_UNAVAILABLE')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)

    fx.keyring.setMode('available')
    const retried = await migrator(fx).run()
    expect(retried.state).toBe('completed')
    expect(retried.summary).toEqual(before)
  })

  it('用户在迁移过程中取消：保持明文权威，原数据完整，重试不重复插入', async () => {
    const fx = fixture(4, 6)
    const before = summarizeDirectory(fx.sourceDir)
    const signal = { aborted: false }
    const running = migrator(fx, { signal, failAfterCopiedFiles: 2 })
    const cancelled = await running.run()
    expect(cancelled.state).toBe('interrupted')
    expect(cancelled.error?.code).toBe('INTERRUPTED')
    expect(cancelled.active).toBe('legacy')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)

    signal.aborted = true
    const userCancel = await migrator(fx, { signal }).run()
    expect(userCancel.state).toBe('interrupted')
    expect(userCancel.active).toBe('legacy')

    signal.aborted = false
    const completed = await migrator(fx).run()
    expect(completed.state).toBe('completed')
    expect(completed.summary).toEqual(before)
    // 重试复用同一代目录与检查点，不产生重复记录。
    expect(completed.generation).toBe(cancelled.generation)
  })

  it('复制阶段崩溃：重新打开后从检查点续跑，不重复写入', async () => {
    const fx = fixture(4, 6)
    const before = summarizeDirectory(fx.sourceDir)
    let crashed = false
    try {
      await migrator(fx, { crashAfterCopiedFiles: 3 }).run()
    } catch (error) {
      crashed = true
      expect(String(error)).toContain('模拟复制阶段崩溃')
    }
    expect(crashed).toBe(true)
    const interrupted = migrator(fx).inspect()!
    expect(interrupted.state).toBe('copying')
    expect(Object.keys(interrupted.files)).toHaveLength(3)
    expect(interrupted.active).toBe('legacy')

    const recovered = await migrator(fx).run()
    expect(recovered.state).toBe('completed')
    expect(recovered.active).toBe('encrypted')
    expect(recovered.summary).toEqual(before)
    const store = migrator(fx).activeStore()
    const events = (store.readFileOrNull('sessions/s0001/events.jsonl.enc')?.toString('utf8') ?? '')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string })
    expect(events.filter((event) => event.type === 'message')).toHaveLength(6)
  })

  it('校验阶段篡改密文：校验失败、保持明文权威、原始数据不丢', async () => {
    const fx = fixture(2, 4)
    const before = summarizeDirectory(fx.sourceDir)
    const first = await migrator(fx).run()
    expect(first.state).toBe('completed')
    // 人为把状态退回 copying 并让检查点哈希与实际内容不一致，再触发校验。
    const statePath = join(fx.encryptedRoot, 'migration-state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    state.state = 'copying'
    state.active = 'legacy'
    delete state.verifiedAt
    writeFileSync(statePath, JSON.stringify(state))
    // 让检查点记录的明文哈希与实际密文不符（模拟复制后数据损坏/被篡改）。
    state.files['memory.json'].plaintextSha256 = 'deadbeef'
    writeFileSync(statePath, JSON.stringify(state))

    const failed = await migrator(fx).run()
    expect(failed.state).toBe('failed')
    expect(failed.error?.code).toBe('VERIFY_FAILED')
    expect(failed.active).toBe('legacy')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    // 显式回退始终可用（明文备份保留）。
    await migrator(fx).rollback()
    expect(migrator(fx).inspect()?.active).toBe('legacy')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
  })

  it('切换阶段崩溃（已验证）：恢复时完成原子切换，不产生半切换状态', async () => {
    const fx = fixture(2, 4)
    const before = summarizeDirectory(fx.sourceDir)
    let crashed = false
    try {
      await migrator(fx, { crashAtState: 'switching' }).run()
    } catch (error) {
      crashed = String(error).includes('模拟崩溃')
    }
    expect(crashed).toBe(true)
    const during = migrator(fx).inspect()!
    expect(during.state).toBe('switching')
    expect(during.active).toBe('legacy')
    expect(during.verifiedAt).toBeDefined()

    const recovered = await migrator(fx).recover()
    expect(recovered.state).toBe('completed')
    expect(recovered.active).toBe('encrypted')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    expect(migrator(fx).activeStore().readJson<{ version: number }>('projects.json.enc').version).toBe(1)
  })

  it('切换阶段崩溃（未验证）：恢复时回退到明文，拒绝把未验证数据当权威', async () => {
    const fx = fixture(2, 3)
    const statePath = join(fx.encryptedRoot, 'migration-state.json')
    // 构造「状态为 switching 但没有 verifiedAt」的崩溃现场。
    await migrator(fx).run()
    const completed = JSON.parse(readFileSync(statePath, 'utf8'))
    completed.state = 'switching'
    completed.active = 'legacy'
    delete completed.verifiedAt
    writeFileSync(statePath, JSON.stringify(completed))
    const recovered = await migrator(fx).recover()
    expect(recovered.state).toBe('rollback-required')
    expect(recovered.active).toBe('legacy')
    expect(recovered.error?.code).toBe('INTERRUPTED')
  })

  it('迁移完成后再次启动：幂等，不重复迁移；钥匙串锁定不影响既有密文完整性', async () => {
    const fx = fixture(3, 5)
    const before = summarizeDirectory(fx.sourceDir)
    await migrator(fx).run()
    const again = await migrator(fx).run()
    expect(again.state).toBe('completed')
    expect(again.summary).toBeUndefined()

    // 模拟已安装设备上系统钥匙串暂不可用：不能打开，也不覆盖任何数据。
    fx.keyring.setMode('locked')
    const lockedProvider = new FileKeyProvider({ dataDir: fx.dataDir, keyring: fx.keyring })
    const locked = new StorageMigrator({
      sourceDir: fx.sourceDir,
      encryptedRoot: fx.encryptedRoot,
      provider: lockedProvider,
    })
    expect(() => locked.activeStore().readJson('projects.json.enc')).toThrowError(/KEY_|系统/)
    fx.keyring.setMode('available')
    const unlocked = new StorageMigrator({
      sourceDir: fx.sourceDir,
      encryptedRoot: fx.encryptedRoot,
      provider: new FileKeyProvider({ dataDir: fx.dataDir, keyring: fx.keyring }),
    })
    expect(unlocked.activeStore().readJson('memory.json.enc')).toBeTruthy()
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
  })

  it('不支持的格式版本与未登记加密数据：安全退出，不覆盖原数据', async () => {
    const fx = fixture(1, 2)
    const projectsPath = join(fx.sourceDir, 'projects.json')
    const original = readFileSync(projectsPath, 'utf8')
    const parsed = JSON.parse(original)
    parsed.version = 2
    writeFileSync(projectsPath, JSON.stringify(parsed))
    const unsupported = await migrator(fx).run()
    expect(unsupported.state).toBe('failed')
    expect(unsupported.error?.code).toBe('FORMAT_UNSUPPORTED')
    expect(existsSync(join(fx.dataDir, 'prototype-keys.json'))).toBe(false)

    // 恢复旧格式版本，制造「未登记但已有加密文件」的现场。
    writeFileSync(projectsPath, original)
    const other = fixture(1, 2)
    await migrator(other).run()
    rmSync(join(other.encryptedRoot, 'migration-state.json'), { force: true })
    const blocked = await migrator(other).run()
    expect(blocked.state).toBe('failed')
    expect(blocked.error?.code).toBe('UNREGISTERED_ENCRYPTED_DATA')
    expect(blocked.active).toBe('legacy')
  })

  it('状态文件版本不支持：明确失败且不触碰数据与密钥', async () => {
    const fx = fixture(1, 2)
    const statePath = join(fx.encryptedRoot, 'migration-state.json')
    await migrator(fx).run()
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    state.version = 99
    writeFileSync(statePath, JSON.stringify(state))
    const result = await migrator(fx).run()
    expect(result.state).toBe('failed')
    expect(result.error?.code).toBe('FORMAT_UNSUPPORTED')
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)
  })

  it('明文迁移备份：默认保留；清理必须显式确认；清理后不能再回退', async () => {
    const fx = fixture(2, 3)
    await migrator(fx).run()
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: false })).rejects.toMatchObject({
      code: 'ROLLBACK_UNAVAILABLE' as MigrationErrorCode,
    })
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)

    // 清理前可回退到明文。
    await migrator(fx).rollback()
    expect(migrator(fx).inspect()?.active).toBe('legacy')
    const rerun = await migrator(fx).run()
    expect(rerun.state).toBe('completed')

    // 显式确认后清理明文副本；之后回退被拒绝。
    await migrator(fx).cleanupPlaintextBackup({ confirm: true })
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(false)
    expect(migrator(fx).inspect()?.plaintextBackup.retained).toBe(false)
    await expect(migrator(fx).rollback()).rejects.toMatchObject({
      code: 'ROLLBACK_UNAVAILABLE' as MigrationErrorCode,
    })
    // 加密侧仍完整可读。
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
  })
})

function migratorStateVersion(encryptedRoot: string): number {
  const state = JSON.parse(readFileSync(join(encryptedRoot, 'migration-state.json'), 'utf8'))
  return state.version as number
}
