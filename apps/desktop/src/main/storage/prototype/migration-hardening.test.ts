import { setFixtureMode } from '../../test-permissions'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { runInlineSync } from './fixture-runtime'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import {
  StorageMigrator,
  type MigrationErrorCode,
  type MigrationHooks,
  type MigrationOptions,
} from './migration'
import {
  summarizeDirectory,
  writeSyntheticLegacyStorage,
  type StorageSummary,
} from './synthetic'

/**
 * R1–R34：迁移恢复可靠性、状态丢失安全与明文备份清理（全部隔离合成数据）。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-r17-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      setFixtureMode(dir, 0o700)
    } catch {
      /* ignore */
    }
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

interface Fixture {
  dataDir: string
  sourceDir: string
  encryptedRoot: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  expected: StorageSummary
}

function fixture(sessions = 2, messagesPerSession = 4): Fixture {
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

async function migrateAndCrashAtSwitching(fx: Fixture): Promise<void> {
  try {
    await migrator(fx, { crashAtState: 'switching' }).run()
    throw new Error('should have crashed')
  } catch (error) {
    expect(String(error)).toContain('模拟崩溃')
  }
}

function statePath(fx: Fixture): string {
  return join(fx.encryptedRoot, 'migration-state.json')
}

function readState(fx: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(statePath(fx), 'utf8')) as Record<string, unknown>
}

function writeState(fx: Fixture, state: Record<string, unknown>): void {
  writeFileSync(statePath(fx), `${JSON.stringify(state, null, 2)}\n`)
}

function genDir(fx: Fixture): string {
  const state = readState(fx)
  return join(fx.encryptedRoot, state.generation as string)
}

describe('R1–R10 切换阶段恢复与 completed 重入校验', () => {
  it('R1 switching 后 generation 目录丢失：不得返回 completed/encrypted，原数据可恢复', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    await migrateAndCrashAtSwitching(fx)
    const gen = genDir(fx)
    renameSync(gen, join(fx.dataDir, 'moved-generation'))
    const result = await migrator(fx).recover()
    expect(result.state).not.toBe('completed')
    expect(result.active).not.toBe('encrypted')
    expect(result.error?.code).toBe('GENERATION_MISSING')
    expect(result.lifecycle).toBe('recovery-required')
    // 不自动创建新的空代目录掩盖故障。
    expect(existsSync(gen)).toBe(false)
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    expect(readState(fx).state).toBe('recovery-required')
    // 原始数据完整时保留安全恢复路径：显式回退后可重新迁移。
    await migrator(fx).rollback()
    const retried = await migrator(fx).run()
    expect(retried.state).toBe('completed')
    expect(retried.active).toBe('encrypted')
    expect(retried.summary).toEqual(before)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
  })

  it('R2 switching 后单个必要文件丢失：判为不完整，保持明文权威', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    await migrateAndCrashAtSwitching(fx)
    unlinkSync(join(genDir(fx), 'projects.json.enc'))
    const result = await migrator(fx).recover()
    expect(result.state).toBe('recovery-required')
    expect(result.active).toBe('legacy')
    expect(result.error?.code).toBe('GENERATION_MISSING')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
  })

  it('R3 switching 后加密文件内容损坏：判为损坏，不宣布成功', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    await migrateAndCrashAtSwitching(fx)
    const target = join(genDir(fx), 'memory.json.enc')
    const raw = readFileSync(target)
    raw[10] = (raw[10] ?? 0) ^ 0xff
    writeFileSync(target, raw)
    const result = await migrator(fx).recover()
    expect(result.state).toBe('recovery-required')
    expect(result.active).toBe('legacy')
    expect(result.error?.code).toBe('VERIFY_FAILED')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
  })

  it('R4 switching 后密钥暂时不可用：保持 switching/legacy 并明确提示，解锁后可恢复', async () => {
    const fx = fixture()
    await migrateAndCrashAtSwitching(fx)
    fx.keyring.setMode('locked')
    const lockedProvider = new FileKeyProvider({ dataDir: fx.dataDir, keyring: fx.keyring })
    const locked = new StorageMigrator({
      sourceDir: fx.sourceDir,
      encryptedRoot: fx.encryptedRoot,
      provider: lockedProvider,
    }).recover()
    const result = await locked
    expect(result.state).not.toBe('completed')
    expect(result.active).toBe('legacy')
    expect(result.lifecycle).toBe('key-unavailable')
    expect(result.error?.code).toBe('KEY_UNAVAILABLE')
    const stored = readState(fx)
    expect(stored.state).toBe('switching')
    expect(stored.active).toBe('legacy')

    fx.keyring.setMode('available')
    const recovered = await migrator(fx).recover()
    expect(recovered.state).toBe('completed')
    expect(recovered.active).toBe('encrypted')
  })

  it('R5 switching 后 generation 与状态/清单不匹配：拒绝切换', async () => {
    const fx = fixture()
    await migrateAndCrashAtSwitching(fx)
    // 篡改代目录清单的实例标识，制造与迁移记录不一致。
    const manifestPath = join(genDir(fx), 'generation.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest.instanceId = 'other-instance'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const result = await migrator(fx).recover()
    expect(result.state).toBe('recovery-required')
    expect(result.active).toBe('legacy')
    expect(result.error?.code).toBe('GENERATION_MISMATCH')
  })

  it('R6 switching 后旧数据发生合法新增：拒绝切换到旧快照，新增数据保留', async () => {
    const fx = fixture()
    await migrateAndCrashAtSwitching(fx)
    const newFile = join(fx.sourceDir, 'sessions/s0001/new-events.jsonl')
    writeFileSync(newFile, '{"type":"message","text":"迁移后新增"}\n')
    const result = await migrator(fx).recover()
    expect(result.state).toBe('recovery-required')
    expect(result.active).toBe('legacy')
    expect(result.error?.code).toBe('SOURCE_CHANGED')
    expect(readFileSync(newFile, 'utf8')).toContain('迁移后新增')
    expect(readState(fx).active).toBe('legacy')
  })

  it('R7 switching 后所有文件完整：重新校验通过后正常恢复', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    await migrateAndCrashAtSwitching(fx)
    const result = await migrator(fx).recover()
    expect(result.state).toBe('completed')
    expect(result.active).toBe('encrypted')
    expect(result.lifecycle).toBe('encrypted-active')
    expect(result.summary).toEqual(before)
    expect(migrator(fx).activeStore().readJson('memory.json.enc')).toBeTruthy()
  })

  it('R8 completed 后 generation 被删除：重入不得无条件返回成功', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const done = await migrator(fx).run()
    expect(done.state).toBe('completed')
    const gen = genDir(fx)
    rmSync(gen, { recursive: true, force: true })
    expect(() => migrator(fx).activeStore()).toThrowError(/GENERATION_MISSING|缺失/)
    const again = await migrator(fx).run()
    expect(again.state).toBe('recovery-required')
    expect(again.active).toBe('legacy')
    expect(again.error?.code).toBe('GENERATION_MISSING')
    expect(existsSync(gen)).toBe(false)
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
  })

  it('R9 completed 后加密文件不完整：重入判为失败，保留原始数据', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    await migrator(fx).run()
    const gen = genDir(fx)
    const target = join(gen, 'sessions/s0001/events.jsonl.enc')
    writeFileSync(target, Buffer.from('{"broken":true}\n'))
    const again = await migrator(fx).run()
    expect(again.state).toBe('recovery-required')
    expect(again.active).toBe('legacy')
    expect(again.error?.code).toBe('VERIFY_FAILED')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
  })

  it('R10 恢复过程再次中断并重新恢复：可重复恢复且结果一致', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    await migrateAndCrashAtSwitching(fx)
    fx.keyring.setMode('unavailable')
    const interrupted = await migrator(fx).recover()
    expect(interrupted.state).not.toBe('completed')
    expect(readState(fx).state).toBe('switching')
    fx.keyring.setMode('available')
    const recovered = await migrator(fx).recover()
    expect(recovered.state).toBe('completed')
    expect(recovered.summary).toEqual(before)
    const again = await migrator(fx).recover()
    expect(again.state).toBe('completed')
  })
})

describe('R11–R22 状态文件丢失/损坏与初始化判定', () => {
  it('R11 无状态文件但存在完整 generation：不创建空数据，可显式恢复', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const done = await migrator(fx).run()
    const gen = done.generation
    renameSync(statePath(fx), join(fx.dataDir, 'state-backup.json'))
    const result = await migrator(fx).run()
    expect(result.state).toBe('failed')
    expect(result.error?.code).toBe('UNREGISTERED_ENCRYPTED_DATA')
    expect(result.detectedGenerations).toEqual([gen])
    expect(result.detectedGenerationsComplete).toEqual([gen])
    // 不创建新的空代目录、不写状态文件。
    expect(readdirSync(fx.encryptedRoot).filter((name) => name.startsWith('gen-'))).toEqual([gen])
    expect(existsSync(statePath(fx))).toBe(false)
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)

    const adopted = await migrator(fx).adoptGeneration(gen, { confirm: true })
    expect(adopted.state).toBe('completed')
    expect(adopted.active).toBe('encrypted')
    expect(adopted.summary).toEqual(before)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
  })

  it('R12 无状态文件且 generation 不完整：拒绝恢复与初始化', async () => {
    const fx = fixture()
    const done = await migrator(fx).run()
    renameSync(statePath(fx), join(fx.dataDir, 'state-backup.json'))
    unlinkSync(join(fx.encryptedRoot, done.generation, 'projects.json.enc'))
    const result = await migrator(fx).run()
    expect(result.error?.code).toBe('UNREGISTERED_ENCRYPTED_DATA')
    expect(result.detectedGenerationsComplete).toEqual([])
    await expect(
      migrator(fx).adoptGeneration(done.generation, { confirm: true }),
    ).rejects.toMatchObject({ code: 'GENERATION_MISSING' as MigrationErrorCode })
    expect(readdirSync(fx.encryptedRoot).filter((n) => n.startsWith('gen-'))).toEqual([
      done.generation,
    ])
  })

  it('R13 无状态文件且存在多个 generation：不按修改时间自动选择最新', async () => {
    const fx = fixture()
    const done = await migrator(fx).run()
    const second = 'gen-secondary'
    cpSync(join(fx.encryptedRoot, done.generation), join(fx.encryptedRoot, second), {
      recursive: true,
    })
    const manifestPath = join(fx.encryptedRoot, second, 'generation.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest.generation = second
    writeFileSync(manifestPath, JSON.stringify(manifest))
    renameSync(statePath(fx), join(fx.dataDir, 'state-backup.json'))
    const result = await migrator(fx).run()
    expect(result.state).toBe('failed')
    expect(result.error?.code).toBe('UNREGISTERED_ENCRYPTED_DATA')
    expect(result.detectedGenerations).toEqual([done.generation, second])
    expect(existsSync(statePath(fx))).toBe(false)
    await expect(migrator(fx).adoptGeneration(second, { confirm: false })).rejects.toMatchObject({
      code: 'RECOVERY_REQUIRED' as MigrationErrorCode,
    })
  })

  it('R14 状态文件 JSON 损坏：保留原文件、不初始化空数据', async () => {
    const fx = fixture()
    await migrator(fx).run()
    const corrupted = '{"version": 1, "state": "completed"'
    writeFileSync(statePath(fx), corrupted)
    const gensBefore = readdirSync(fx.encryptedRoot).filter((n) => n.startsWith('gen-'))
    const result = await migrator(fx).run()
    expect(result.state).toBe('recovery-required')
    expect(result.error?.code).toBe('STATE_CORRUPT')
    expect(result.lifecycle).toBe('recovery-required')
    expect(readFileSync(statePath(fx), 'utf8')).toBe(corrupted)
    expect(readdirSync(fx.encryptedRoot).filter((n) => n.startsWith('gen-'))).toEqual(gensBefore)
    expect(summarizeDirectory(fx.sourceDir)).toEqual(fx.expected)
  })

  it('R15 状态文件为空文件：保留现场、不初始化空数据', async () => {
    const fx = fixture()
    await migrator(fx).run()
    writeFileSync(statePath(fx), '')
    const result = await migrator(fx).run()
    expect(result.state).toBe('recovery-required')
    expect(result.error?.code).toBe('STATE_CORRUPT')
    expect(readFileSync(statePath(fx), 'utf8')).toBe('')
  })

  it('R16 状态格式版本未知：明确失败且不触碰原文件', async () => {
    const fx = fixture()
    await migrator(fx).run()
    const state = readState(fx)
    state.version = 99
    writeState(fx, state)
    const beforeRaw = readFileSync(statePath(fx), 'utf8')
    const result = await migrator(fx).run()
    expect(result.state).toBe('failed')
    expect(result.error?.code).toBe('FORMAT_UNSUPPORTED')
    expect(readFileSync(statePath(fx), 'utf8')).toBe(beforeRaw)
    expect(summarizeDirectory(fx.sourceDir)).toEqual(fx.expected)
  })

  it('R17 状态文件指向不存在的 generation：不自动创建空代目录', async () => {
    const fx = fixture()
    await migrator(fx).run()
    const state = readState(fx)
    state.generation = 'gen-does-not-exist'
    writeState(fx, state)
    const result = await migrator(fx).run()
    expect(result.state).toBe('recovery-required')
    expect(result.active).toBe('legacy')
    expect(result.error?.code).toBe('GENERATION_MISSING')
    expect(existsSync(join(fx.encryptedRoot, 'gen-does-not-exist'))).toBe(false)
  })

  it('R18 原始数据目录权限不足：不得视为空目录或首次安装', async () => {
    const fx = fixture()
    const dataDir = tempDir()
    const sourceDir = join(dataDir, 'legacy')
    writeSyntheticLegacyStorage(sourceDir, { sessions: 1, messagesPerSession: 2 })
    const encryptedRoot = join(dataDir, 'encrypted')
    const provider = new FileKeyProvider({
      dataDir,
      keyring: new MockSystemKeyring('acct-a'),
    })
    try {
      setFixtureMode(sourceDir, 0o000)
      const result = await new StorageMigrator({
        sourceDir,
        encryptedRoot,
        provider,
      }).run()
      expect(result.state).toBe('failed')
      expect(result.error?.code).toBe('SOURCE_UNAVAILABLE')
      expect(existsSync(encryptedRoot)).toBe(false)
      expect(existsSync(statePathFor(encryptedRoot))).toBe(false)
    } finally {
      setFixtureMode(sourceDir, 0o700)
    }
  })

  it('R19 密钥文件存在但数据目录不存在：安全恢复状态，不创建空目录', async () => {
    const dataDir = tempDir()
    const sourceDir = join(dataDir, 'legacy-missing')
    const encryptedRoot = join(dataDir, 'encrypted-missing')
    const keyring = new MockSystemKeyring('acct-a')
    const provider = new FileKeyProvider({ dataDir, keyring })
    provider.getOrCreateKey('storage', { create: true })
    const result = await new StorageMigrator({ sourceDir, encryptedRoot, provider }).run()
    expect(result.state).toBe('recovery-required')
    expect(result.lifecycle).toBe('data-incomplete')
    expect(result.error?.code).toBe('DATA_INCOMPLETE')
    expect(existsSync(encryptedRoot)).toBe(false)
  })

  it('R20 真正的首次安装：无数据无密钥时建立空加密结构', async () => {
    const dataDir = tempDir()
    const sourceDir = join(dataDir, 'legacy')
    const encryptedRoot = join(dataDir, 'encrypted')
    const provider = new FileKeyProvider({
      dataDir,
      keyring: new MockSystemKeyring('acct-a'),
    })
    const m = new StorageMigrator({ sourceDir, encryptedRoot, provider })
    const result = await m.run()
    expect(result.state).toBe('completed')
    expect(result.active).toBe('encrypted')
    expect(result.lifecycle).toBe('fresh-install')
    expect(readdirSync(encryptedRoot).filter((n) => n.startsWith('gen-'))).toHaveLength(1)
    expect(m.inspect()?.plaintextBackup.retained).toBe(false)
  })

  it('R21 状态丢失后恢复原状态文件：原加密数据正常可读', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const done = await migrator(fx).run()
    const savedState = join(fx.dataDir, 'saved-state.json')
    renameSync(statePath(fx), savedState)
    const blocked = await migrator(fx).run()
    expect(blocked.error?.code).toBe('UNREGISTERED_ENCRYPTED_DATA')
    expect(readdirSync(fx.encryptedRoot).filter((n) => n.startsWith('gen-'))).toEqual([
      done.generation,
    ])
    renameSync(savedState, statePath(fx))
    const store = migrator(fx).activeStore()
    expect(store.readJson('projects.json.enc')).toBeTruthy()
    expect(store.readFileOrNull('sessions/s0001/events.jsonl.enc')).toBeTruthy()
    expect(migrator(fx).inspect()?.state).toBe('completed')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
  })

  it('R22 多次重复启动不创建额外空 generation', async () => {
    const fx = fixture()
    await migrator(fx).run()
    const gens = readdirSync(fx.encryptedRoot).filter((n) => n.startsWith('gen-'))
    for (let i = 0; i < 3; i += 1) {
      const result = await migrator(fx).run()
      expect(result.state).toBe('completed')
    }
    expect(readdirSync(fx.encryptedRoot).filter((n) => n.startsWith('gen-'))).toEqual(gens)

    const freshDir = tempDir()
    const fresh = new StorageMigrator({
      sourceDir: join(freshDir, 'legacy'),
      encryptedRoot: join(freshDir, 'encrypted'),
      provider: new FileKeyProvider({
        dataDir: freshDir,
        keyring: new MockSystemKeyring('acct-a'),
      }),
    })
    await fresh.run()
    await fresh.run()
    await fresh.run()
    expect(readdirSync(join(freshDir, 'encrypted')).filter((n) => n.startsWith('gen-'))).toHaveLength(
      1,
    )
  })
})

describe('R23–R34 明文备份清理安全', () => {
  async function completedFixture(): Promise<Fixture> {
    const fx = fixture()
    const result = await migrator(fx).run()
    expect(result.state).toBe('completed')
    return fx
  }

  it('R23 迁移后源文件内容变化：拒绝删除并保留修改后的文件', async () => {
    const fx = await completedFixture()
    writeFileSync(join(fx.sourceDir, 'projects.json'), '{"version":1,"changed":true}\n')
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'CLEANUP_CONFLICT' as MigrationErrorCode,
    })
    expect(readFileSync(join(fx.sourceDir, 'projects.json'), 'utf8')).toContain('changed')
    expect(existsSync(join(fx.sourceDir, 'memory.json'))).toBe(true)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
  })

  it('R24 源文件等长内容变化：通过哈希检出并拒绝删除', async () => {
    const fx = await completedFixture()
    const rel = 'memory.json'
    const original = readFileSync(join(fx.sourceDir, rel), 'utf8')
    const tampered = original.replace('长期记忆条目 1', '伪造记忆条目 1')
    expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(original))
    writeFileSync(join(fx.sourceDir, rel), tampered)
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'CLEANUP_CONFLICT' as MigrationErrorCode,
    })
    expect(readFileSync(join(fx.sourceDir, rel), 'utf8')).toBe(tampered)
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)
  })

  it('R25 迁移后新增业务文件：不得删除新增文件且拒绝清理', async () => {
    const fx = await completedFixture()
    const added = join(fx.sourceDir, 'sessions/s0001/new-record.json')
    writeFileSync(added, '{"new":true}\n')
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'CLEANUP_CONFLICT' as MigrationErrorCode,
    })
    expect(readFileSync(added, 'utf8')).toBe('{"new":true}\n')
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)
  })

  it('R26 迁移后新增未知文件：不得递归清空目录，原文件保持', async () => {
    const fx = await completedFixture()
    const unknown = join(fx.sourceDir, 'unknown.bin')
    writeFileSync(unknown, Buffer.from([1, 2, 3, 4]))
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'CLEANUP_CONFLICT' as MigrationErrorCode,
    })
    expect(readFileSync(unknown)).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(readFileSync(join(fx.sourceDir, 'projects.json'), 'utf8')).toContain('合成项目')
  })

  it('R27 源文件被替换为目录：停止清理，不删除目录或其他数据', async () => {
    const fx = await completedFixture()
    const target = join(fx.sourceDir, 'projects.json')
    unlinkSync(target)
    mkdirSync(target)
    writeFileSync(join(target, 'inside.txt'), 'keep')
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'CLEANUP_CONFLICT' as MigrationErrorCode,
    })
    expect(readFileSync(join(target, 'inside.txt'), 'utf8')).toBe('keep')
    expect(existsSync(join(fx.sourceDir, 'memory.json'))).toBe(true)
  })

  it('R28 源文件被替换为软链接：拒绝跟随并保留链接与目标', async () => {
    const fx = await completedFixture()
    const outside = join(fx.dataDir, 'outside-secret.txt')
    writeFileSync(outside, 'external-must-survive')
    const target = join(fx.sourceDir, 'projects.json')
    unlinkSync(target)
    symlinkSync(outside, target)
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'CLEANUP_CONFLICT' as MigrationErrorCode,
    })
    expect(readFileSync(outside, 'utf8')).toBe('external-must-survive')
    expect(existsSync(target)).toBe(true)
    expect(existsSync(join(fx.sourceDir, 'memory.json'))).toBe(true)
  })

  it('R29 清理前加密文件损坏：拒绝清理明文', async () => {
    const fx = await completedFixture()
    const gen = genDir(fx)
    const enc = join(gen, 'projects.json.enc')
    const raw = readFileSync(enc)
    raw[12] = (raw[12] ?? 0) ^ 0xff
    writeFileSync(enc, raw)
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'VERIFY_FAILED' as MigrationErrorCode,
    })
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)
    expect(migrator(fx).inspect()?.plaintextBackup.retained).toBe(true)
  })

  it('R30 清理前密钥不可用：拒绝清理并保留全部明文', async () => {
    const fx = await completedFixture()
    fx.keyring.setMode('locked')
    const locked = new StorageMigrator({
      sourceDir: fx.sourceDir,
      encryptedRoot: fx.encryptedRoot,
      provider: new FileKeyProvider({ dataDir: fx.dataDir, keyring: fx.keyring }),
    })
    await expect(locked.cleanupPlaintextBackup({ confirm: true })).rejects.toMatchObject({
      code: 'KEY_UNAVAILABLE' as MigrationErrorCode,
    })
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)
    expect(migrator(fx).inspect()?.plaintextBackup.cleanedFiles).toEqual([])
  })

  it('R31 清理过程中发生异常：记录实际进度，重试可完成', async () => {
    const fx = await completedFixture()
    let deleted = 0
    const hooks: MigrationHooks = {
      afterCleanupDelete: () => {
        deleted += 1
        throw new Error('模拟清理中断')
      },
    }
    await expect(
      migrator(fx).cleanupPlaintextBackup({ confirm: true, hooks }),
    ).rejects.toMatchObject({ code: 'CLEANUP_INTERRUPTED' as MigrationErrorCode })
    expect(deleted).toBe(1)
    const mid = migrator(fx).inspect()!
    expect(mid.plaintextBackup.cleanedFiles).toHaveLength(1)
    expect(mid.plaintextBackup.status).toBe('partial')
    expect(mid.plaintextBackup.retained).toBe(true)
    // 未清理文件仍存在。
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)

    await migrator(fx).cleanupPlaintextBackup({ confirm: true })
    const done = migrator(fx).inspect()!
    expect(done.plaintextBackup.retained).toBe(false)
    expect(done.plaintextBackup.status).toBe('cleaned')
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(false)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
  })

  it('R32 重复清理：安全且幂等，不报错不误删', async () => {
    const fx = await completedFixture()
    await migrator(fx).cleanupPlaintextBackup({ confirm: true })
    const firstState = migrator(fx).inspect()!
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: true })).resolves.toBeUndefined()
    const secondState = migrator(fx).inspect()!
    expect(secondState.plaintextBackup.cleanedFiles).toEqual(firstState.plaintextBackup.cleanedFiles)
    expect(secondState.plaintextBackup.retained).toBe(false)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
  })

  it('R33 未明确确认清理：拒绝且不删除任何文件', async () => {
    const fx = await completedFixture()
    await expect(migrator(fx).cleanupPlaintextBackup({ confirm: false })).rejects.toMatchObject({
      code: 'ROLLBACK_UNAVAILABLE' as MigrationErrorCode,
    })
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(true)
    expect(migrator(fx).inspect()?.plaintextBackup.retained).toBe(true)
  })

  it('R34 清理时另一个进程仍在写入源目录：停止清理并保留新写入数据', async () => {
    const fx = await completedFixture()
    const rels = Object.keys(migrator(fx).inspect()!.files).sort()
    const firstRel = rels[0]!
    const touchedRel = rels.find((rel) => rel !== firstRel)!
    let injected = false
    const hooks: MigrationHooks = {
      afterCleanupDelete: (rel) => {
        if (rel === firstRel && !injected) {
          injected = true
          // 真实独立进程向源目录中的另一个文件追加内容，模拟并发写入者。
          const script = `require('node:fs').appendFileSync(${JSON.stringify(
            join(fx.sourceDir, touchedRel),
          )}, '\\n{"concurrent":true}\\n')`
          const child = runInlineSync(script)
          expect(child.status).toBe(0)
        }
      },
    }
    await expect(
      migrator(fx).cleanupPlaintextBackup({ confirm: true, hooks }),
    ).rejects.toMatchObject({ code: 'CLEANUP_CONFLICT' as MigrationErrorCode })
    // 被并发写入的文件必须保留且包含新写入内容。
    const raw = readFileSync(join(fx.sourceDir, touchedRel), 'utf8')
    expect(raw).toContain('"concurrent":true')
    const state = migrator(fx).inspect()!
    expect(state.plaintextBackup.status).toBe('partial')
    expect(state.plaintextBackup.retained).toBe(true)
    expect(state.plaintextBackup.cleanedFiles).toEqual([firstRel])
  })
})

function statePathFor(encryptedRoot: string): string {
  return join(encryptedRoot, 'migration-state.json')
}
