import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getConfigDir, resolveElectronUserDataDir } from './config-paths'

const created: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('resolveElectronUserDataDir', () => {
  it('正式默认数据目录 ~/.nioma 映射到旧的 appData/Nioma（不迁移既有浏览器存储）', () => {
    vi.stubEnv('NIOMA_HOME', '')
    vi.stubEnv('NIOMA_DEV', '')
    const appData = '/tmp/nioma-test-app-data'
    expect(resolveElectronUserDataDir(appData)).toBe(join(appData, 'Nioma'))

    // NIOMA_HOME 显式指向同一个正式目录，也映射到同一 userData（同一把单实例锁）。
    process.env.NIOMA_HOME = join(homedir(), '.nioma')
    expect(resolveElectronUserDataDir(appData, `${join(homedir(), '.nioma')}/`)).toBe(
      join(appData, 'Nioma'),
    )
  })

  it('开发态 ~/.nioma-dev、隔离测试目录各自独立，且不与正式目录共用', () => {
    const appData = '/tmp/nioma-test-app-data'
    const prod = resolveElectronUserDataDir(appData, resolve(homedir(), '.nioma'))
    const dev = resolveElectronUserDataDir(appData, resolve(homedir(), '.nioma-dev'))
    expect(prod).toBe(join(appData, 'Nioma'))
    expect(dev).not.toBe(prod)
    expect(dev.startsWith(join(appData, 'Nioma-'))).toBe(true)

    const homeA = mkdtempSync(join(tmpdir(), 'nioma-userdata-a-'))
    const homeB = mkdtempSync(join(tmpdir(), 'nioma-userdata-b-'))
    created.push(homeA, homeB)
    const dataA = resolveElectronUserDataDir(appData, homeA)
    const dataB = resolveElectronUserDataDir(appData, homeB)
    expect(dataA).not.toBe(dataB)
    expect(dataA).not.toBe(prod)
    expect(dataA).not.toBe(dev)
    // 同一数据目录的两次解析必须稳定（否则两次启动拿到不同锁）。
    expect(resolveElectronUserDataDir(appData, homeA)).toBe(dataA)
    expect(resolveElectronUserDataDir(appData, join(homeA, '.', ''))).toBe(dataA)
  })

  it('getConfigDir 仍按 NIOMA_HOME / NIOMA_DEV 区分业务目录', () => {
    vi.stubEnv('NIOMA_HOME', '')
    vi.stubEnv('NIOMA_DEV', '1')
    expect(getConfigDir()).toBe(join(homedir(), '.nioma-dev'))
    const home = mkdtempSync(join(tmpdir(), 'nioma-config-dir-'))
    created.push(home)
    vi.stubEnv('NIOMA_HOME', home)
    expect(getConfigDir()).toBe(home)
  })
})
