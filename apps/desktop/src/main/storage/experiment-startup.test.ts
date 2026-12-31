import { setFixtureMode } from '../test-permissions'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assessEncryptedStorageStartup,
  createEncryptedExperimentStorage,
  resolveEncryptedStorageExperiment,
} from './encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'

/**
 * 第十九轮 P0-3：统一加密存储权威状态与启动安全门禁。
 * 只操作独立临时目录与模拟钥匙串。
 */

const tempDirs: string[] = []
const chmodRestores: Array<() => void> = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-startup-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const restore of chmodRestores.splice(0).reverse()) {
    try {
      restore()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function envFor(home: string, key: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NIOMA_ENCRYPTION_EXPERIMENT: '1',
    NIOMA_HOME: home,
    NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
    NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: key,
    ...overrides,
  }
}

function seedEncryptedProject(home: string, key: string): string {
  const res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
  expect(res.enabled).toBe(true)
  const store = res.projectStoreFactory!(home)
  store.createProject({ name: 'STARTUP_PROJECT', root: home })
  res.storage!.close()
  return join(home, 'encrypted-experiment')
}

describe('启动决策矩阵：明文 / 加密 / 阻塞', () => {
  it('真正空白安装与已有明文安装被区分，普通启动仍为明文模式', () => {
    const fresh = tempDir()
    const freshRes = resolveEncryptedStorageExperiment({ env: {}, configDir: fresh })
    expect(freshRes.enabled).toBe(false)
    expect(freshRes.storageMode).toBe('plaintext')
    expect(freshRes.startup?.decision).toBe('fresh-install')

    const existing = tempDir()
    writeFileSync(join(existing, 'projects.json'), JSON.stringify({ version: 1, projects: [], sessions: [] }))
    const existingRes = resolveEncryptedStorageExperiment({ env: {}, configDir: existing })
    expect(existingRes.storageMode).toBe('plaintext')
    expect(existingRes.startup?.decision).toBe('plaintext-existing')
  })

  it('配置完整且空白：加密模式启用，状态为 encrypted-ready', () => {
    const home = tempDir()
    const key = randomBytes(32).toString('hex')
    const res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.enabled).toBe(true)
    expect(res.storageMode).toBe('encrypted')
    expect(res.startup?.decision).toBe('encrypted-ready')
    expect(res.projectStoreFactory!(home).listProjects()).toEqual([])
    res.storage!.close()
  })

  it('已初始化加密数据但开关关闭 / 密钥缺失 / 模式缺失：阻塞而不是静默回退明文', () => {
    const home = tempDir()
    const key = randomBytes(32).toString('hex')
    seedEncryptedProject(home, key)
    const cases: Array<[string, NodeJS.ProcessEnv]> = [
      ['开关关闭', { NIOMA_ENCRYPTION_EXPERIMENT: '' }],
      ['缺少测试密钥', envFor(home, '')],
      ['模式错误', envFor(home, key, { NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'real' })],
    ]
    for (const [label, env] of cases) {
      const res = resolveEncryptedStorageExperiment({ env, configDir: home })
      expect(res.storageMode, label).toBe('blocked')
      expect(res.blocked, label).toBe(true)
      expect(res.startup?.decision, label).toBe('encrypted-config-incomplete')
      const store = res.projectStoreFactory!(home)
      expect(store.getRecoveryStatus().health).not.toBe('ok')
      expect(store.isReadOnly()).toBe(true)
      expect(store.listProjects()).toEqual([])
      expect(() => store.createProject({ name: '不应写入', root: home })).toThrowError(/只读/)
      expect(() => res.sessionLog!.appendTurnStart('s1', 't1', '不应写入')).toThrowError(
        /ENCRYPTION_CONFIG_INCOMPLETE|只读|配置不完整|回退明文/,
      )
      // 不回退明文：不得创建明文 projects.json / sessions 目录内容
      expect(existsSync(join(home, 'projects.json'))).toBe(false)
      expect(existsSync(join(home, 'sessions', 's1', 'events.jsonl'))).toBe(false)
      res.storage?.close()
    }
    // 恢复完整配置后可正常读取既有项目。
    const ok = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(ok.storageMode).toBe('encrypted')
    expect(ok.projectStoreFactory!(home).listProjects().map((p) => p.name)).toEqual(['STARTUP_PROJECT'])
    ok.storage!.close()
  })

  it('数据存在但初始化状态缺失：判定 encrypted-state-missing 并阻塞', () => {
    const home = tempDir()
    const key = randomBytes(32).toString('hex')
    const root = seedEncryptedProject(home, key)
    rmSync(join(root, 'state'), { recursive: true, force: true })
    const res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.storageMode).toBe('blocked')
    expect(res.startup?.decision).toBe('encrypted-state-missing')
    expect(res.projectStoreFactory!(home).isReadOnly()).toBe(true)
    res.storage?.close()
  })

  it('项目元数据缺失 / 损坏 / 格式不支持 / 权限不足：各有明确阻塞决策', () => {
    const home = tempDir()
    const key = randomBytes(32).toString('hex')
    const root = seedEncryptedProject(home, key)
    const metaFile = join(root, 'meta', 'projects.json.enc')
    const moved = join(home, 'meta-moved.enc')

    renameSync(metaFile, moved)
    let res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.storageMode).toBe('blocked')
    expect(res.startup?.decision).toBe('encrypted-metadata-missing')
    res.storage?.close()
    renameSync(moved, metaFile)

    const original = new Uint8Array(await_readFile(metaFile))
    writeFileSync(metaFile, 'not-envelope', 'utf8')
    res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.startup?.decision).toBe('encrypted-metadata-corrupt')
    res.storage?.close()
    writeFileSync(metaFile, original)

    setFixtureMode(metaFile, 0o000)
    chmodRestores.push(() => setFixtureMode(metaFile, 0o600))
    res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.startup?.decision).toBe('encrypted-permission-denied')
    res.storage?.close()
    setFixtureMode(metaFile, 0o600)

    const stateFile = join(root, 'state', 'storage-state.json')
    writeFileSync(stateFile, JSON.stringify({ format: 'nioma-encrypted-storage-state', schemaVersion: 99 }), 'utf8')
    res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.startup?.decision).toBe('encrypted-format-unsupported')
    res.storage?.close()
  })

  it('密钥暂不可用（密钥注册表损坏）：判定 encrypted-key-unavailable 且可重试', () => {
    const home = tempDir()
    const key = randomBytes(32).toString('hex')
    const root = seedEncryptedProject(home, key)
    writeFileSync(join(root, 'keys', 'experiment-keys.json'), '{corrupt', 'utf8')
    const res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.storageMode).toBe('blocked')
    expect(res.startup?.decision).toBe('encrypted-key-unavailable')
    expect(res.startup?.retryable).toBe(true)
    expect(res.projectStoreFactory!(home).isReadOnly()).toBe(true)
    res.storage?.close()
  })

  it('迁移未完成与待恢复备份：阻塞写入并报告明确决策', () => {
    const home = tempDir()
    const key = randomBytes(32).toString('hex')
    const root = seedEncryptedProject(home, key)
    writeFileSync(join(root, 'migration-state.json'), JSON.stringify({ state: 'copying' }), 'utf8')
    let res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.startup?.decision).toBe('encrypted-migration-incomplete')
    expect(res.storageMode).toBe('blocked')
    res.storage?.close()
    writeFileSync(join(root, 'migration-state.json'), JSON.stringify({ state: 'completed' }), 'utf8')
    mkdirSync(join(root, '.restore-tmp-abc'), { recursive: true })
    res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.startup?.decision).toBe('encrypted-backup-pending')
    expect(res.storageMode).toBe('blocked')
    res.storage?.close()
  })

  it('软链接 / 路径别名指向隔离目录之外：拒绝启用且不触碰目标目录', () => {
    const home = tempDir()
    const outside = tempDir()
    const key = randomBytes(32).toString('hex')
    symlinkSync(outside, join(home, 'encrypted-experiment'))
    const res = resolveEncryptedStorageExperiment({ env: envFor(home, key), configDir: home })
    expect(res.storageMode).toBe('blocked')
    expect(res.startup?.decision).toBe('storage-error')
    expect(res.startup?.code).toBe('STORAGE_PATH_UNSAFE')
    expect(readdirSync(outside)).toEqual([])
  })

  it('正式/开发数据目录与不一致的 NIOMA_HOME 仍被拒绝，且不误判为加密存储', () => {
    const home = tempDir()
    const other = tempDir()
    const key = randomBytes(32).toString('hex')
    for (const env of [
      envFor(home, key, { NIOMA_HOME: other }),
      envFor(home, key, { NIOMA_HOME: home, NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: 'short' }),
    ]) {
      const assessment = assessEncryptedStorageStartup({ env, configDir: home })
      expect(assessment.mode).toBe('plaintext')
      expect(assessment.encryptedDataPresent).toBe(false)
    }
  })
})

// 同步读取小工具（避免在测试正文引入 await 依赖）。
function await_readFile(path: string): Uint8Array {
  const { readFileSync } = require('node:fs') as typeof import('node:fs')
  return new Uint8Array(readFileSync(path))
}

function createBundleWithoutStateForTesting(home: string, key: string): void {
  const rootDir = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(key, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  const bundle = createEncryptedExperimentStorage({ rootDir, provider })
  bundle.storage.close()
}
void createBundleWithoutStateForTesting
