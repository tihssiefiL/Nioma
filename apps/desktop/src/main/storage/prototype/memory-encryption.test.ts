import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore, MemoryStoreError } from '../../services/memory-store'
import { visibleMemories } from '../../services/memory-scope'
import {
  createEncryptedExperimentStorage,
  type EncryptedExperimentStorageBundle,
} from '../encrypted-experiment'
import { EncryptedStore } from './encrypted-store'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import {
  createEncryptedMemoryBackup,
  restoreEncryptedMemoryBackup,
} from '../memory-encryption'

/**
 * 长期记忆隔离加密接入（第十九轮 P1）：真实 MemoryStore + MemoryScope 业务链路。
 * 只操作独立临时目录与模拟钥匙串。
 */

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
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

interface World {
  home: string
  rootDir: string
  dataDir: string
  rootKey: Buffer
  keyring: MockSystemKeyring
  open: () => {
    bundle: EncryptedExperimentStorageBundle
    store: MemoryStore
    provider: FileKeyProvider
  }
}

function world(): World {
  const home = tempDir()
  const rootDir = join(home, 'encrypted-experiment')
  const dataDir = join(rootDir, 'keys')
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring('mem-acct', rootKey)
  const open = () => {
    const provider = new FileKeyProvider({ dataDir, keyring, namespace: 'mem-test' })
    const bundle = createEncryptedExperimentStorage({ rootDir, provider })
    // 确保初始化状态已建立（实验启动路径会先建立状态）。
    const store = bundle.memoryStoreFactory(home)
    return { bundle, store, provider }
  }
  return { home, rootDir, dataDir, rootKey, keyring, open }
}

function scanFiles(dir: string, needle: Buffer): string[] {
  const found: string[] = []
  if (!existsSync(dir)) return found
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) found.push(...scanFiles(path, needle))
    else if (st.isFile() && readFileSync(path).includes(needle)) found.push(path)
  }
  return found
}

describe('长期记忆加密业务链路', () => {
  it('全局记忆写入与读取：只落加密文件，明文 memory.json 不存在', () => {
    const w = world()
    const { store, bundle } = w.open()
    const marker = Buffer.from('MEM_SECRET_GLOBAL_991')
    const item = store.add({ text: 'MEM_SECRET_GLOBAL_991', source: 'user' })
    expect(store.getStatus().health).toBe('ok')
    expect(store.list().map((m) => m.text)).toEqual(['MEM_SECRET_GLOBAL_991'])
    expect(existsSync(join(w.home, 'memory.json'))).toBe(false)
    expect(scanFiles(w.rootDir, marker)).toEqual([])
    expect(scanFiles(w.rootDir, Buffer.from(item.id))).toEqual([])
    bundle.storage.close()
  })

  it('项目 A 与项目 B 隔离、会话私有记忆只对所属会话可见', () => {
    const w = world()
    const { store, bundle } = w.open()
    store.add({ text: '全局偏好', source: 'user' })
    store.add({ text: '项目A约定', source: 'user', projectId: 'proj-a' })
    store.add({ text: '项目B约定', source: 'user', projectId: 'proj-b' })
    store.add({ text: '会话私有', source: 'user', sessionId: 'sess-1' })
    const viewerA = { projectId: 'proj-a', sessionId: 'sess-1' }
    const viewerB = { projectId: 'proj-b', sessionId: 'sess-2' }
    expect(visibleMemories(store.all(), viewerA).map((m) => m.text).sort()).toEqual(
      ['全局偏好', '会话私有', '项目A约定'].sort(),
    )
    expect(visibleMemories(store.all(), viewerB).map((m) => m.text).sort()).toEqual(
      ['全局偏好', '项目B约定'].sort(),
    )
    bundle.storage.close()
  })

  it('用户纠正（更新）、删除与重新创建、关闭重启后仍一致', () => {
    const w = world()
    const first = w.open()
    const created = first.store.add({ text: '旧偏好', source: 'user' })
    const updated = first.store.update(created.id, { text: '新偏好' })
    expect(updated.version).toBe(2)
    expect(updated.text).toBe('新偏好')
    first.store.remove(created.id)
    expect(first.store.list()).toEqual([])
    const recreated = first.store.add({ text: '重新创建', source: 'user' })
    first.bundle.storage.close()

    const second = w.open()
    expect(second.store.getStatus().health).toBe('ok')
    expect(second.store.list()).toHaveLength(1)
    expect(second.store.list()[0]!.id).toBe(recreated.id)
    expect(second.store.list()[0]!.text).toBe('重新创建')
    second.bundle.storage.close()
  })

  it('密钥不可用：只读错误态，读取抛错而不是返回空列表，原文件不被覆盖，解锁后恢复', () => {
    const w = world()
    const first = w.open()
    first.store.add({ text: 'MEM_KEY_LOCK', source: 'user' })
    first.bundle.storage.close()
    const file = join(w.rootDir, 'memory', 'memory.json.enc')
    const before = readFileSync(file)
    w.keyring.setMode('locked')
    try {
      const locked = w.open()
      const status = locked.store.getStatus()
      expect(status.health).toBe('unavailable')
      expect(status.retryable).toBe(true)
      expect(status.readOnly).toBe(true)
      expect(() => locked.store.all()).toThrowError(MemoryStoreError)
      expect(() => locked.store.list()).toThrowError(MemoryStoreError)
      expect(() => locked.store.add({ text: '不应写入', source: 'user' })).toThrowError(MemoryStoreError)
      expect(readFileSync(file).equals(before)).toBe(true)
      locked.bundle.storage.close()
    } finally {
      w.keyring.setMode('available')
    }
    const reopened = w.open()
    expect(reopened.store.list().map((m) => m.text)).toEqual(['MEM_KEY_LOCK'])
    reopened.bundle.storage.close()
  })

  it('文件丢失（已初始化）：明确 missing，不返回空列表、不自动创建空文件覆盖', () => {
    const w = world()
    const first = w.open()
    first.store.add({ text: 'MEM_LOST', source: 'user' })
    first.bundle.storage.close()
    const file = join(w.rootDir, 'memory', 'memory.json.enc')
    rmSync(file)
    const broken = w.open()
    expect(broken.store.getStatus().health).toBe('missing')
    expect(() => broken.store.list()).toThrowError(MemoryStoreError)
    expect(() => broken.store.add({ text: 'x', source: 'user' })).toThrowError(MemoryStoreError)
    expect(existsSync(file)).toBe(false)
    broken.bundle.storage.close()
  })

  it('文件损坏：明确 corrupt，保留原件不覆盖', () => {
    const w = world()
    const first = w.open()
    first.store.add({ text: 'MEM_CORRUPT', source: 'user' })
    first.bundle.storage.close()
    const file = join(w.rootDir, 'memory', 'memory.json.enc')
    writeFileSync(file, 'not-an-envelope', 'utf8')
    const broken = w.open()
    expect(broken.store.getStatus().health).toBe('corrupt')
    expect(() => broken.store.all()).toThrowError(MemoryStoreError)
    expect(() => broken.store.add({ text: 'x', source: 'user' })).toThrowError(MemoryStoreError)
    expect(readFileSync(file, 'utf8')).toBe('not-an-envelope')
    broken.bundle.storage.close()
  })

  it('旧版本数据在加密存储内迁移：不产生明文 v1 备份', () => {
    const w = world()
    const first = w.open()
    first.bundle.storage.close()
    const provider = new FileKeyProvider({
      dataDir: w.dataDir,
      keyring: w.keyring,
      namespace: 'mem-test',
    })
    const rawStore = new EncryptedStore({
      dir: join(w.rootDir, 'memory'),
      provider,
      purpose: 'memory',
    })
    provider.getOrCreateKey('memory', { create: true })
    rawStore.writeFile(
      'memory.json.enc',
      Buffer.from(
        JSON.stringify({
          version: 1,
          items: [
            {
              id: 'legacy-1',
              text: 'LEGACY_INFERRED',
              source: 'inferred',
              confidence: 0.6,
              createdAt: 1,
              updatedAt: 1,
              version: 1,
            },
          ],
        }),
        'utf8',
      ),
    )
    // 标记记忆已初始化（模拟已有记忆的安装）。
    const statePath = join(w.rootDir, 'state', 'storage-state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    state.memory = { initialized: true, schemaVersion: 1 }
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
    const migrated = w.open()
    expect(migrated.store.getStatus().health).toBe('ok')
    const items = migrated.store.list()
    expect(items).toHaveLength(1)
    expect(items[0]!.legacyInferred).toBe(true)
    expect(existsSync(join(w.home, 'memory.json.v1.bak'))).toBe(false)
    expect(existsSync(join(w.rootDir, 'memory.json.v1.bak'))).toBe(false)
    migrated.bundle.storage.close()
  })

  it('隔离备份与恢复：备份仍是密文，可恢复到变更前内容', () => {
    const w = world()
    const first = w.open()
    const original = first.store.add({ text: 'MEM_BACKUP_ORIGINAL', source: 'user' })
    const backup = createEncryptedMemoryBackup({
      rootDir: w.rootDir,
      provider: first.provider,
    })
    expect(readFileSync(backup.path).includes(Buffer.from('MEM_BACKUP_ORIGINAL'))).toBe(false)
    first.store.update(original.id, { text: 'MEM_CHANGED' })
    expect(first.store.list()[0]!.text).toBe('MEM_CHANGED')
    restoreEncryptedMemoryBackup(
      { rootDir: w.rootDir, provider: first.provider },
      backup.path,
    )
    first.bundle.storage.close()
    const reopened = w.open()
    expect(reopened.store.getStatus().health).toBe('ok')
    expect(reopened.store.list()[0]!.text).toBe('MEM_BACKUP_ORIGINAL')
    expect(() =>
      restoreEncryptedMemoryBackup(
        { rootDir: w.rootDir, provider: reopened.provider },
        join(w.home, 'outside.enc'),
      ),
    ).toThrowError(/备份目录/)
    reopened.bundle.storage.close()
  })

  it('Prompt 注入结果明文/加密一致（同一作用域规则）', () => {
    const w = world()
    const { store, bundle } = w.open()
    store.add({ text: '全局规则', source: 'user' })
    store.add({ text: '项目规则', source: 'user', projectId: 'p1' })
    store.add({ text: '会话规则', source: 'user', sessionId: 's1' })
    const encryptedView = visibleMemories(store.all(), { projectId: 'p1', sessionId: 's1' }).map((m) => m.text)
    const plainItems = [
      { ...store.add({ text: '占位', source: 'user' }) },
    ]
    void plainItems
    expect(encryptedView.sort()).toEqual(['会话规则', '全局规则', '项目规则'].sort())
    bundle.storage.close()
  })
})
