import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import { StorageMigrator } from './migration'
import {
  createEncryptedBackup,
  readEncryptedBackup,
  recoverInterruptedRestore,
  restoreEncryptedBackup,
} from './backup'
import {
  summarizeFileMap,
  summarizeDirectory,
  writeSyntheticLegacyStorage,
  type StorageSummary,
} from './synthetic'

/**
 * C1–C15：真实独立子进程退出后的迁移/清理/恢复验证。
 *
 * 边界说明：这些用例验证进程被终止后（未执行 finally/清理）的状态与恢复，
 * 以及关键写入路径的 fsync + 原子 rename；它们不等价于真实断电/内核缓存丢失测试。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-c-'): string {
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
  keyringAccount: string
  rootKey: Buffer
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  expected: StorageSummary
}

function fixture(sessions = 2, messagesPerSession = 4): Fixture {
  const dataDir = tempDir()
  const sourceDir = join(dataDir, 'legacy')
  const encryptedRoot = join(dataDir, 'encrypted')
  const expected = writeSyntheticLegacyStorage(sourceDir, { sessions, messagesPerSession })
  const keyringAccount = 'acct-c'
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring(keyringAccount, rootKey)
  const provider = new FileKeyProvider({ dataDir, keyring })
  return { dataDir, sourceDir, encryptedRoot, keyringAccount, rootKey, keyring, provider, expected }
}

function migrator(fx: Fixture): StorageMigrator {
  return new StorageMigrator({
    sourceDir: fx.sourceDir,
    encryptedRoot: fx.encryptedRoot,
    provider: new FileKeyProvider({ dataDir: fx.dataDir, keyring: new MockSystemKeyring(fx.keyringAccount, fx.rootKey) }),
    lockStaleMs: 0,
  })
}

function childFixture(): string {
  return join(__dirname, 'fixtures', 'migration-child.ts')
}

function runChild(
  action: string,
  fx: Fixture,
  extra: Record<string, unknown> = {},
): { status: number | null; json: Record<string, unknown> | null; stdout: string; stderr: string } {
  const child = spawnSync(
    process.execPath,
    [
      childFixture(),
      action,
      JSON.stringify({
        dataDir: fx.dataDir,
        sourceDir: fx.sourceDir,
        encryptedRoot: fx.encryptedRoot,
        keyringAccount: fx.keyringAccount,
        rootKeyHex: fx.rootKey.toString('hex'),
        ...extra,
      }),
    ],
    { encoding: 'utf8', timeout: 30_000 },
  )
  let json: Record<string, unknown> | null = null
  try {
    json = JSON.parse(child.stdout) as Record<string, unknown>
  } catch {
    json = null
  }
  return { status: child.status, json, stdout: child.stdout, stderr: child.stderr }
}

function tmpFilesUnder(dir: string): string[] {
  const found: string[] = []
  if (!existsSync(dir)) return found
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.tmp')) found.push(full)
    }
  }
  walk(dir)
  return found
}

function keyKinds(fx: Fixture): string[] {
  return fx.provider
    .describe()
    .keys.map((key) => `${key.kid}:${key.purpose}:${key.keyVersion}:${key.retired}`)
    .sort()
}

function assertStoreMatches(fx: Fixture, expected: StorageSummary): void {
  const store = migrator(fx).activeStore()
  const eventsText = store.readFileOrNull('sessions/s0001/events.jsonl.enc')?.toString('utf8') ?? ''
  const events = eventsText
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { type?: string })
  expect(events.filter((e) => e.type === 'message').length).toBe(
    (expected.messages / expected.sessions) | 0,
  )
  const lastSessionId = `s${String(expected.sessions).padStart(4, '0')}`
  const attachments = store.readJson<{ items: Array<{ dataBase64: string }> }>(
    `sessions/${lastSessionId}/attachments.json.enc`,
  )
  const binary = Buffer.from(attachments.items[0]!.dataBase64, 'base64')
  expect(createHash('sha256').update(binary).digest('hex')).toBe(expected.binaryAttachmentSha)
  const projects = store.readJson<{ projects: unknown[]; sessions: unknown[] }>('projects.json.enc')
  expect(projects.projects.length).toBe(expected.projects)
  expect(projects.sessions.length).toBe(expected.sessions)
}

async function recoverAndAssert(fx: Fixture, expected: StorageSummary, checkStore = true): Promise<void> {
  const result = await migrator(fx).recover()
  expect(result.state).toBe('completed')
  expect(result.active).toBe('encrypted')
  if (result.summary !== undefined) expect(result.summary).toEqual(expected)
  expect(summarizeDirectory(fx.sourceDir)).toEqual(expected)
  // 不额外创建 generation、不遗留锁/临时文件、不生成多余密钥。
  const gens = readdirSync(fx.encryptedRoot).filter((name) => name.startsWith('gen-'))
  expect(gens).toHaveLength(1)
  expect(existsSync(join(fx.encryptedRoot, '.migration.lock'))).toBe(false)
  expect(tmpFilesUnder(fx.encryptedRoot)).toEqual([])
  const keysAfter = keyKinds(fx)
  expect(keysAfter.length).toBeLessThanOrEqual(1)
  if (checkStore) assertStoreMatches(fx, expected)
  const again = await migrator(fx).recover()
  expect(again.state).toBe('completed')
  expect(again.active).toBe('encrypted')
  expect(keyKinds(fx)).toEqual(keysAfter)
  if (again.summary !== undefined) expect(again.summary).toEqual(expected)
}

describe('C1–C10 迁移关键检查点真实进程退出恢复', () => {
  const scenarios: Array<{
    id: string
    point: string
    detail?: number
    checkBefore?: (fx: Fixture) => void
  }> = [
    { id: 'C1 准备阶段退出', point: 'preparing' },
    {
      id: 'C2 创建 generation 后退出',
      point: 'generation-created',
      checkBefore: (fx) => {
        const dirs = readdirSync(fx.encryptedRoot).filter((n) => n.startsWith('gen-'))
        expect(dirs).toHaveLength(1)
      },
    },
    { id: 'C3 复制第一个文件后退出', point: 'copied-file', detail: 1 },
    { id: 'C4 复制一半后退出', point: 'copied-file', detail: 4 },
    { id: 'C5 复制全部完成但未验证时退出', point: 'all-copied' },
    { id: 'C6 部分校验完成后退出', point: 'verified-file', detail: 2 },
    { id: 'C7 写入 verifiedAt 后退出', point: 'verified-at' },
    { id: 'C8 切换前退出', point: 'before-switching' },
    { id: 'C9 切换状态持久化期间退出', point: 'switching-persisted' },
    { id: 'C10 切换完成但尚未清理旧数据时退出', point: 'completed-before-cleanup' },
  ]

  for (const scenario of scenarios) {
    it(`${scenario.id}：原始数据完整、锁可回收、重启后正确恢复且无重复`, async () => {
      const fx = fixture()
      const before = summarizeDirectory(fx.sourceDir)
      const child = runChild('migrate', fx, {
        exitAt: scenario.point,
        ...(scenario.detail !== undefined ? { exitDetail: scenario.detail } : {}),
      })
      expect(child.status).toBe(70)
      // 子进程真实退出，未执行 finally：锁文件残留但 PID 已退出。
      expect(existsSync(join(fx.encryptedRoot, '.migration.lock'))).toBe(true)
      expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
      const midState = migrator(fx).inspect()
      expect(midState).not.toBeNull()
      expect(['preparing', 'copying', 'verifying', 'switching', 'completed']).toContain(
        midState!.state,
      )
      scenario.checkBefore?.(fx)
      await recoverAndAssert(fx, before)
      // 不产生重复项目/会话/消息；明文未泄漏到加密代目录。
      const state = migrator(fx).inspect()!
      const rawGen = readFileSync(
        join(fx.encryptedRoot, state.generation, 'projects.json.enc'),
        'utf8',
      )
      expect(rawGen).not.toContain('合成项目')
    })
  }

  it('C11 备份恢复暂存写入阶段退出：目标不变，暂存可清理', () => {
    const fx = fixture()
    const backupFile = join(fx.dataDir, 'backup.niomabak')
    createEncryptedBackup({
      sourceDir: fx.sourceDir,
      outputFile: backupFile,
      passphrase: 'synthetic-pass-123',
      sourceInstanceId: 'instance-a',
    })
    const { manifest } = readEncryptedBackup(backupFile, 'synthetic-pass-123')
    const target = join(fx.dataDir, 'restore-target')
    const restoreChild = join(__dirname, 'fixtures', 'restore-child.ts')
    const child = spawnSync(
      process.execPath,
      [
        restoreChild,
        backupFile,
        target,
        'synthetic-pass-123',
        JSON.stringify({ exitAt: 'staging-file-written', exitDetail: 3 }),
      ],
      { encoding: 'utf8', timeout: 30_000 },
    )
    expect(child.status).toBe(70)
    expect(existsSync(target)).toBe(false)
    const leftovers = readdirSync(fx.dataDir).filter((n) => n.includes('.restore-tmp-'))
    expect(leftovers.length).toBeGreaterThan(0)
    recoverInterruptedRestore({ targetDir: target, action: 'discard' })
    expect(readdirSync(fx.dataDir).filter((n) => n.includes('.restore-tmp-'))).toEqual([])
    const restored = restoreEncryptedBackup({
      backupFile,
      targetDir: target,
      passphrase: 'synthetic-pass-123',
    })
    expect(restored.summary).toEqual(manifest.summary)
  })

  it('C12 明文备份清理过程中退出：进度已持久化，可继续清理至完成', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const first = await migrator(fx).run()
    expect(first.state).toBe('completed')
    const child = runChild('cleanup', fx, { exitAt: 'cleanup-deleted', exitDetail: 1 })
    expect(child.status).toBe(70)
    const mid = migrator(fx).inspect()!
    expect(mid.plaintextBackup.cleanedFiles).toHaveLength(1)
    expect(mid.plaintextBackup.retained).toBe(true)
    expect(mid.plaintextBackup.status).toBe('cleaning')
    // 明文剩余文件还在，加密数据完整。
    const remaining = Object.keys(mid.files).filter((rel) => existsSync(join(fx.sourceDir, rel)))
    expect(remaining.length).toBe(Object.keys(mid.files).length - 1)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
    // 残留锁由父进程清理/回收后继续清理。
    const res = await migrator(fx).cleanupPlaintextBackup({ confirm: true })
    expect(res).toBeUndefined()
    const done = migrator(fx).inspect()!
    expect(done.plaintextBackup.retained).toBe(false)
    expect(done.plaintextBackup.status).toBe('cleaned')
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(false)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
    expect(before.projects).toBeGreaterThan(0)
  })

  it('C13 恢复流程本身再次退出：可反复恢复直到完成', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const crash = runChild('migrate', fx, { exitAt: 'switching-persisted' })
    expect(crash.status).toBe(70)
    expect(migrator(fx).inspect()?.state).toBe('switching')
    const recoveryCrash = runChild('recover', fx, { exitAt: 'recovery-switching-verified', exitDetail: 1 })
    expect(recoveryCrash.status).toBe(70)
    // 恢复中途退出：状态仍为 switching，明文仍是权威。
    expect(migrator(fx).inspect()?.state).toBe('switching')
    expect(migrator(fx).inspect()?.active).toBe('legacy')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    await recoverAndAssert(fx, before)
  })

  it('C14 迁移与取消同时发生：保持明文权威，原始数据不丢', () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const child = runChild('migrate', fx, {
      abortAt: { point: 'copied-file', detail: 2 },
    })
    expect(child.status).toBe(0)
    const result = (child.json as { result?: { state: string; active: string; error?: { code: string } } }).result!
    expect(result.state).toBe('interrupted')
    expect(result.active).toBe('legacy')
    expect(result.error?.code).toBe('USER_CANCELLED')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    // 取消后再次启动可以续跑至完成，不重复写入。
    const recovered = migrator(fx).run()
    return recovered.then((res) => {
      expect(res.state).toBe('completed')
      expect(res.summary).toEqual(before)
    })
  })

  it('C15 状态记录与实际磁盘内容不一致：不信任状态，判为不完整并保留原数据', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const done = await migrator(fx).run()
    expect(done.state).toBe('completed')
    // 状态声称 completed/verified，但磁盘上删除并篡改一个加密文件。
    unlinkSync(join(fx.encryptedRoot, done.generation, 'memory.json.enc'))
    const statePath = join(fx.encryptedRoot, 'migration-state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
    state.state = 'completed'
    state.active = 'encrypted'
    state.verifiedAt = Date.now()
    writeFileSync(statePath, JSON.stringify(state))
    const result = await migrator(fx).recover()
    expect(result.state).toBe('recovery-required')
    expect(result.active).toBe('legacy')
    expect(result.error?.code).toBe('GENERATION_MISSING')
    expect(summarizeDirectory(fx.sourceDir)).toEqual(before)
    // 显式回退后可重新迁移，数据完整。
    await migrator(fx).rollback()
    const retried = await migrator(fx).run()
    expect(retried.state).toBe('completed')
    expect(retried.summary).toEqual(before)
    expect(migrator(fx).activeStore().readJson('projects.json.enc')).toBeTruthy()
  })

  it('写锁残留按 PID 存活回收：残留锁不会永久阻塞恢复', async () => {
    const fx = fixture()
    const before = summarizeDirectory(fx.sourceDir)
    const crash = runChild('migrate', fx, { exitAt: 'copied-file', exitDetail: 2 })
    expect(crash.status).toBe(70)
    const lockPath = join(fx.encryptedRoot, '.migration.lock')
    expect(existsSync(lockPath)).toBe(true)
    const recovered = await migrator(fx).recover()
    expect(recovered.state).toBe('completed')
    expect(recovered.summary).toEqual(before)
    expect(existsSync(lockPath)).toBe(false)
    // 已完成后源目录清理不被锁残留阻塞。
    await migrator(fx).cleanupPlaintextBackup({ confirm: true })
    expect(existsSync(join(fx.sourceDir, 'projects.json'))).toBe(false)
  })
})
