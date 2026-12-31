import { setFixtureMode } from '../../test-permissions'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectSessionStore } from '../../services/project-session-store'
import {
  createEncryptedExperimentStorage,
  type EncryptedExperimentStorageBundle,
} from '../encrypted-experiment'
import { EncryptedStore } from './encrypted-store'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'

/**
 * M1–M15：加密项目元数据初始化状态与异常判定（第十九轮 P0-1）。
 *
 * 核心不变量：
 * - 真正空白安装 / 合法空项目列表 => health=ok；
 * - 已有项目的存储，元数据缺失/不可读/密钥不可用/格式不支持/损坏 =>
 *   绝不能显示 health=ok 且项目数量为 0，且拒绝写入覆盖。
 */

const tempDirs: string[] = []
const chmodRestores: Array<() => void> = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-meta-state-'))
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

interface World {
  home: string
  rootDir: string
  dataDir: string
  rootKey: Buffer
  account: string
  keyring: MockSystemKeyring
  open: () => { bundle: EncryptedExperimentStorageBundle; store: ProjectSessionStore; provider: FileKeyProvider }
}

function world(home = tempDir()): World {
  const rootDir = join(home, 'encrypted-experiment')
  const dataDir = join(rootDir, 'keys')
  const rootKey = randomBytes(32)
  const account = 'meta-state-acct'
  const keyring = new MockSystemKeyring(account, rootKey)
  const open = (): {
    bundle: EncryptedExperimentStorageBundle
    store: ProjectSessionStore
    provider: FileKeyProvider
  } => {
    const provider = new FileKeyProvider({ dataDir, keyring, namespace: 'experiment' })
    const bundle = createEncryptedExperimentStorage({ rootDir, provider })
    const store = bundle.projectStoreFactory(home)
    return { bundle, store, provider }
  }
  return { home, rootDir, dataDir, rootKey, account, keyring, open }
}

function metaFile(w: World): string {
  return join(w.rootDir, 'meta', 'projects.json.enc')
}

function assertNotHealthyEmpty(store: ProjectSessionStore): void {
  const status = store.getRecoveryStatus()
  expect(status.health).not.toBe('ok')
  expect(status.readOnly).toBe(true)
  expect(store.isReadOnly()).toBe(true)
}

describe('M1–M3 初始化状态基线：空白安装与合法空项目列表', () => {
  it('M1 真正空白安装：首次打开为空且健康，不产生空项目元数据文件', () => {
    const w = world()
    const { store } = w.open()
    expect(store.getRecoveryStatus().health).toBe('ok')
    expect(store.listProjects()).toEqual([])
    // 空白安装只写初始化状态，不创建空项目元数据文件。
    expect(existsSync(metaFile(w))).toBe(false)
    const state = JSON.parse(readFileSync(join(w.rootDir, 'state', 'storage-state.json'), 'utf8'))
    expect(state.projectIndex.initialized).toBe(false)
  })

  it('M2 首次创建一个项目后重新打开：项目数量为 1，状态健康', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M2_PROJECT', root: w.home })
    expect(first.store.listProjects()).toHaveLength(1)
    const second = w.open()
    expect(second.store.getRecoveryStatus().health).toBe('ok')
    expect(second.store.listProjects().map((p) => p.name)).toEqual(['M2_PROJECT'])
  })

  it('M3 用户合法删除所有项目后重新打开：健康空列表而不是数据异常', () => {
    const w = world()
    const first = w.open()
    const project = first.store.createProject({ name: 'M3_PROJECT', root: w.home })
    first.store.removeProject(project.id)
    expect(first.store.listProjects()).toHaveLength(0)
    const second = w.open()
    expect(second.store.getRecoveryStatus().health).toBe('ok')
    expect(second.store.listProjects()).toEqual([])
  })
})

describe('M4–M15 元数据异常：不误判为健康空项目，不覆盖旧数据', () => {
  it('M4 已有项目元数据文件被移走：health=missing 且拒绝写入，恢复后恢复正常', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M4_PROJECT', root: w.home })
    const moved = join(w.home, 'projects.json.enc.moved')
    renameSync(metaFile(w), moved)
    const broken = w.open()
    assertNotHealthyEmpty(broken.store)
    expect(broken.store.getRecoveryStatus().health).toBe('missing')
    expect(broken.store.listProjects()).toHaveLength(0)
    expect(() => broken.store.createProject({ name: '不应写入', root: w.home })).toThrowError(/只读/)
    expect(existsSync(metaFile(w))).toBe(false)
    // M12 恢复原始元数据后重新打开
    renameSync(moved, metaFile(w))
    const restored = w.open()
    expect(restored.store.getRecoveryStatus().health).toBe('ok')
    expect(restored.store.listProjects().map((p) => p.name)).toEqual(['M4_PROJECT'])
  })

  it('M5 元数据目录整体丢失：仍能由初始化状态识别为 missing', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M5_PROJECT', root: w.home })
    rmSync(join(w.rootDir, 'meta'), { recursive: true, force: true })
    const broken = w.open()
    assertNotHealthyEmpty(broken.store)
    expect(broken.store.getRecoveryStatus().health).toBe('missing')
    expect(() => broken.store.createProject({ name: '不应写入', root: w.home })).toThrowError(/只读/)
    // 不自动创建新的空权威元数据
    expect(existsSync(metaFile(w))).toBe(false)
  })

  it('M6 元数据读取权限不足：进入只读错误态，不视为空项目', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M6_PROJECT', root: w.home })
    const path = metaFile(w)
    setFixtureMode(path, 0o000)
    chmodRestores.push(() => setFixtureMode(path, 0o600))
    const broken = w.open()
    const status = broken.store.getRecoveryStatus()
    expect(status.health).toBe('unavailable')
    expect(status.readOnly).toBe(true)
    expect(broken.store.listProjects()).toEqual([])
    expect(() => broken.store.createProject({ name: '不应写入', root: w.home })).toThrowError(/只读/)
  })

  it('M7 密钥暂时不可用：进入可重试的只读状态，不当作首次安装，恢复后可读', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M7_PROJECT', root: w.home })
    w.keyring.setMode('locked')
    try {
      const locked = w.open()
      const status = locked.store.getRecoveryStatus()
      expect(status.health).toBe('unavailable')
      expect(status.retryable).toBe(true)
      expect(status.readOnly).toBe(true)
      expect(locked.store.listProjects()).toEqual([])
      expect(() => locked.store.createProject({ name: '不应写入', root: w.home })).toThrowError(/只读/)
    } finally {
      w.keyring.setMode('available')
    }
    const reopened = w.open()
    expect(reopened.store.getRecoveryStatus().health).toBe('ok')
    expect(reopened.store.listProjects().map((p) => p.name)).toEqual(['M7_PROJECT'])
  })

  it('M8 元数据格式版本未知：报告 unsupported，不迁移也不覆盖', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M8_PROJECT', root: w.home })
    const metaStore = new EncryptedStore({
      dir: join(w.rootDir, 'meta'),
      provider: first.provider,
      purpose: 'session-meta',
    })
    const before = JSON.stringify({ version: 99, projects: [{ id: 'x', name: 'FUTURE', root: '/x' }], sessions: [] })
    metaStore.writeFile('projects.json.enc', Buffer.from(before, 'utf8'))
    const broken = w.open()
    const status = broken.store.getRecoveryStatus()
    expect(status.health).toBe('unsupported')
    expect(status.readOnly).toBe(true)
    expect(broken.store.listProjects()).toEqual([])
    expect(() => broken.store.createProject({ name: '不应写入', root: w.home })).toThrowError(/只读/)
    expect(metaStore.readFileOrNull('projects.json.enc')?.toString('utf8')).toBe(before)
  })

  it('M9 元数据损坏：报告 corrupt，保留密文不覆盖', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M9_PROJECT', root: w.home })
    const path = metaFile(w)
    writeFileSync(path, '{"损坏的密文": true}\n', 'utf8')
    const broken = w.open()
    assertNotHealthyEmpty(broken.store)
    expect(broken.store.getRecoveryStatus().health).toBe('corrupt')
    expect(() => broken.store.createProject({ name: '不应写入', root: w.home })).toThrowError(/只读|损坏/)
    expect(readFileSync(path, 'utf8')).toContain('损坏的密文')
  })

  it('M10 元数据缺失但会话文件存在：判定为 missing 而不是新安装', () => {
    const w = world()
    const first = w.open()
    equalHealthyBlank(first.store)
    first.bundle.storage.appendEvent('session-with-data', { type: 'message/user', text: 'M10_SYNTH' })
    first.bundle.storage.close()
    // 元数据从未写入（projectIndex.initialized=false），但已有会话数据。
    const broken = w.open()
    expect(broken.store.getRecoveryStatus().health).toBe('missing')
    expect(broken.store.isReadOnly()).toBe(true)
    expect(broken.store.listProjects()).toEqual([])
  })

  it('M11 元数据缺失但历史备份存在：判定为 missing 而不是新安装', () => {
    const w = world()
    const first = w.open()
    equalHealthyBlank(first.store)
    mkdirSync(join(w.rootDir, 'backups', 'run-1'), { recursive: true })
    writeFileSync(join(w.rootDir, 'backups', 'run-1', '0.bak'), 'synthetic', 'utf8')
    const broken = w.open()
    expect(broken.store.getRecoveryStatus().health).toBe('missing')
    expect(broken.store.isReadOnly()).toBe(true)
  })

  it('M13 错误状态下尝试创建新项目 / 重命名 / 删除 / 创建会话全部被拒绝', () => {
    const w = world()
    const first = w.open()
    const project = first.store.createProject({ name: 'M13_PROJECT', root: w.home })
    first.store.createSession({
      projectId: project.id,
      id: 'm13-session',
      title: 'M13',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    renameSync(metaFile(w), join(w.home, 'moved.enc'))
    const broken = w.open()
    expect(() => broken.store.createProject({ name: 'x', root: w.home })).toThrowError(/只读/)
    expect(() => broken.store.renameProject(project.id, '改名')).toThrowError(/只读|不存在/)
    expect(() => broken.store.removeProject(project.id)).toThrowError(/只读|不存在/)
    expect(() =>
      broken.store.createSession({
        projectId: project.id,
        id: 'm13-new',
        title: 'x',
        channelId: '',
        modelId: '',
        mode: 'agent',
      }),
    ).toThrowError(/只读/)
    expect(() => broken.store.renameSession('m13-session', '改名')).toThrowError(/只读|不存在/)
    expect(() => broken.store.removeSession('m13-session')).toThrowError(/只读|不存在/)
  })

  it('M14 错误状态下禁止直接预览/应用重建索引，也不得混用明文备份恢复', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M14_PROJECT', root: w.home })
    renameSync(metaFile(w), join(w.home, 'moved.enc'))
    const broken = w.open()
    expect(() => broken.store.previewRebuild()).toThrowError(/只读|重建/)
    expect(() =>
      broken.store.applyRebuild({ projects: [], sessions: [], unresolvedSessionIds: [] }),
    ).toThrowError(/只读|重建/)
    // 加密模式绝不读取旧明文 projects.json.bak 恢复入口。
    writeFileSync(join(w.home, 'projects.json.bak'), JSON.stringify({ version: 1, projects: [], sessions: [] }))
    expect(() => broken.store.restoreFromBackup()).toThrowError(/加密存储模式/)
  })

  it('M15 错误状态下连续多次启动不产生新的空权威文件', () => {
    const w = world()
    const first = w.open()
    first.store.createProject({ name: 'M15_PROJECT', root: w.home })
    renameSync(metaFile(w), join(w.home, 'moved.enc'))
    const metaDir = join(w.rootDir, 'meta')
    const before = readdirSync(metaDir).sort()
    const stateBefore = readFileSync(join(w.rootDir, 'state', 'storage-state.json'), 'utf8')
    for (let i = 0; i < 5; i += 1) {
      const broken = w.open()
      expect(broken.store.getRecoveryStatus().health).toBe('missing')
    }
    expect(readdirSync(metaDir).sort()).toEqual(before)
    expect(existsSync(metaFile(w))).toBe(false)
    expect(readFileSync(join(w.rootDir, 'state', 'storage-state.json'), 'utf8')).toBe(stateBefore)
  })
})

function equalHealthyBlank(store: ProjectSessionStore): void {
  expect(store.getRecoveryStatus().health).toBe('ok')
  expect(store.listProjects()).toEqual([])
}
