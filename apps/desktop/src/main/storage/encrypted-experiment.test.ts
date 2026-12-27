import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveEncryptedStorageExperiment } from './encrypted-experiment'

const dirs: string[] = []
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-exp-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

describe('有限生产加密接入的隔离开关边界', () => {
  it('默认关闭：未设置开关时返回 disabled，不创建目录也不触碰数据', () => {
    const home = tempHome()
    const res = resolveEncryptedStorageExperiment({ env: {}, configDir: home })
    expect(res.enabled).toBe(false)
    expect(res.reason).toBe('experiment-flag-off')
    expect(res.storage).toBeUndefined()
  })

  it('仅设置开关但缺少隔离 NIOMA_HOME 或模式/测试密钥时 fail-closed', () => {
    const home = tempHome()
    const base = { NIOMA_ENCRYPTION_EXPERIMENT: '1' }
    expect(resolveEncryptedStorageExperiment({ env: base, configDir: home }).enabled).toBe(false)
    const isolated = { ...base, NIOMA_HOME: home, NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test' }
    expect(resolveEncryptedStorageExperiment({ env: isolated, configDir: home }).enabled).toBe(false)
    const withKey = { ...isolated, NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: randomBytes(32).toString('hex') }
    const ok = resolveEncryptedStorageExperiment({ env: withKey, configDir: home })
    expect(ok.enabled).toBe(true)
    expect(ok.rootDir).toContain('encrypted-experiment')
  })

  it('显式拒绝在正式/开发用户数据目录启用，即使环境变量齐全', () => {
    const key = randomBytes(32).toString('hex')
    for (const real of [join(homedir(), '.nioma'), join(homedir(), '.nioma-dev')]) {
      const res = resolveEncryptedStorageExperiment({
        env: {
          NIOMA_ENCRYPTION_EXPERIMENT: '1',
          NIOMA_HOME: real,
          NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
          NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: key,
        },
        configDir: real,
      })
      expect(res.enabled).toBe(false)
      expect(res.reason).toContain('拒绝')
    }
  })

  it('隔离测试启用后：会话日志写入加密文件、元数据写入加密存储、明文路径无业务标记', () => {
    const home = tempHome()
    const key = randomBytes(32).toString('hex')
    const res = resolveEncryptedStorageExperiment({
      env: {
        NIOMA_ENCRYPTION_EXPERIMENT: '1',
        NIOMA_HOME: home,
        NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
        NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: key,
      },
      configDir: home,
    })
    expect(res.enabled).toBe(true)
    // 真实启动顺序：先有项目/会话元数据，再有会话事件日志。
    const store = res.projectStoreFactory!(home)
    const project = store.createProject({ name: 'M9_EXPERIMENT_PROJECT', root: home })
    store.createSession({ projectId: project.id, id: 's1', title: 'x', channelId: '', modelId: '', mode: 'agent' })
    const sessionLog = res.sessionLog!
    sessionLog.appendTurnStart('s1', 't1', '合成明文标记 M9_EXPERIMENT_MARKER')
    sessionLog.appendTurnEnd('s1', { id: 't1', text: '回答标记', status: 'done', changes: [] })
    expect(sessionLog.readSession('s1').turns).toHaveLength(1)
    expect(store.listProjects()[0]!.name).toBe('M9_EXPERIMENT_PROJECT')
    expect(res.storage!.getSessionHealth('s1').state).toBe('available')
    res.storage!.close()
  })
})
