import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canonicalizeDataDirPath,
  getConfigDir,
  resolveAutomationUserDataDir,
  resolveElectronUserDataDir,
  shouldRestoreRealKeychain,
} from './config-paths'

const created: string[] = []

function createTempRoot(prefix = 'nioma-canon-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  created.push(root)
  return root
}

function linkDirectory(target: string, link: string): void {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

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

  it('真实目录与其符号链接映射一致；两个真正不同的物理目录仍然隔离', () => {
    const appData = '/tmp/nioma-test-app-data'
    const root = createTempRoot()
    const actual = join(root, 'actual')
    const other = join(root, 'other')
    const link = join(root, 'actual-link')
    mkdirSync(actual)
    mkdirSync(other)
    linkDirectory(actual, link)
    expect(realpathSync.native(link)).toBe(realpathSync.native(actual))

    const actualUserData = resolveElectronUserDataDir(appData, actual)
    expect(resolveElectronUserDataDir(appData, link)).toBe(actualUserData)
    expect(actualUserData).not.toBe(resolveElectronUserDataDir(appData, other))
    expect(canonicalizeDataDirPath(link)).toBe(canonicalizeDataDirPath(actual))
  })

  it('父目录为符号链接时映射一致（含链接后接 ".." 的物理路径语义）', () => {
    const appData = '/tmp/nioma-test-app-data'
    const root = createTempRoot()
    const realParent = join(root, 'real-parent')
    const sub = join(realParent, 'sub')
    const linkedParent = join(root, 'linked-parent')
    mkdirSync(sub, { recursive: true })
    linkDirectory(realParent, linkedParent)

    expect(resolveElectronUserDataDir(appData, join(linkedParent, 'sub'))).toBe(
      resolveElectronUserDataDir(appData, sub),
    )

    // link -> root/other/inner；link/.. 的真实物理语义是 root/other（不是 root）。
    const inner = join(root, 'other', 'inner')
    mkdirSync(inner, { recursive: true })
    const deepLink = join(root, 'deep-link')
    linkDirectory(inner, deepLink)
    // Windows 在解析链接之前先折叠 ..。
    const createdAfter = process.platform === 'win32' ? join(root, 'created-after') : join(root, 'other', 'created-after')
    const viaDotDot = `${deepLink}/../created-after`
    const expected = resolveElectronUserDataDir(appData, createdAfter)
    expect(resolveElectronUserDataDir(appData, viaDotDot)).toBe(expected)
    mkdirSync(createdAfter)
    expect(resolveElectronUserDataDir(appData, viaDotDot)).toBe(expected)
  })

  it('相对路径、尾部斜杠、"." 与 ".." 解析为同一物理目录', () => {
    const appData = '/tmp/nioma-test-app-data'
    const root = createTempRoot()
    const actual = join(root, 'actual')
    const sub = join(actual, 'sub')
    mkdirSync(sub, { recursive: true })
    const expected = resolveElectronUserDataDir(appData, actual)

    const variants = [
      `${actual}/`,
      `${actual}${process.platform === 'win32' ? '\\' : '/'}`,
      join(actual, '.'),
      join(actual, 'sub', '..'),
      `${actual}/./sub/../`,
      relative(process.cwd(), actual),
    ]
    for (const variant of variants) {
      expect(resolveElectronUserDataDir(appData, variant), variant).toBe(expected)
    }
  })

  it('目录首次创建前后以及多层未创建目录的映射保持稳定', () => {
    const appData = '/tmp/nioma-test-app-data'
    const root = createTempRoot()
    const missing = join(root, 'future', 'nested')
    const before = resolveElectronUserDataDir(appData, missing)
    expect(resolveElectronUserDataDir(appData, relative(process.cwd(), missing))).toBe(before)

    mkdirSync(join(root, 'future'), { recursive: true })
    expect(resolveElectronUserDataDir(appData, missing)).toBe(before)
    mkdirSync(missing)
    expect(resolveElectronUserDataDir(appData, missing)).toBe(before)

    // 父目录是符号链接、其下目标目录尚未创建：创建前后一致。
    const target = join(root, 'target')
    const linked = join(root, 'target-link')
    mkdirSync(target)
    linkDirectory(target, linked)
    const linkedMissing = join(linked, 'new-dir', 'deep')
    const beforeLinked = resolveElectronUserDataDir(appData, linkedMissing)
    mkdirSync(join(target, 'new-dir', 'deep'), { recursive: true })
    expect(resolveElectronUserDataDir(appData, linkedMissing)).toBe(beforeLinked)
    expect(resolveElectronUserDataDir(appData, join(target, 'new-dir', 'deep'))).toBe(beforeLinked)
  })

  it('macOS /tmp 与 /private/tmp 路径别名映射一致', () => {
    if (process.platform !== 'darwin') return
    const appData = '/tmp/nioma-test-app-data'
    const root = createTempRoot('nioma-canon-tmp-')
    const name = root.slice(root.lastIndexOf('/') + 1)
    const viaTmp = join('/tmp', name)
    const viaPrivate = join('/private/tmp', name)
    expect(realpathSync.native('/tmp')).toBe('/private/tmp')
    expect(resolveElectronUserDataDir(appData, viaTmp)).toBe(
      resolveElectronUserDataDir(appData, viaPrivate),
    )
  })

  it('默认正式目录与显式 NIOMA_HOME 指向同一物理目录时保持兼容', () => {
    vi.stubEnv('NIOMA_HOME', '')
    vi.stubEnv('NIOMA_DEV', '')
    const appData = '/tmp/nioma-test-app-data'
    const prodDefault = resolveElectronUserDataDir(appData)
    expect(prodDefault).toBe(join(appData, 'Nioma'))

    const prod = join(homedir(), '.nioma')
    for (const variant of [`${prod}/`, join(prod, '.'), relative(process.cwd(), prod)]) {
      expect(resolveElectronUserDataDir(appData, variant), variant).toBe(prodDefault)
    }
  })

  it('普通非别名路径仍使用原映射算法（兼容已有开发/自定义目录）', () => {
    const appData = '/tmp/nioma-test-app-data'
    const cwd = process.cwd()
    if (realpathSync.native(cwd) !== resolve(cwd)) return
    const digest = createHash('sha256').update(resolve(cwd)).digest('hex').slice(0, 12)
    expect(resolveElectronUserDataDir(appData, cwd)).toBe(join(appData, `Nioma-${digest}`))
  })

  it('路径解析失败显式抛错，不静默退回可能并发写入的新锁作用域', () => {
    const appData = '/tmp/nioma-test-app-data'
    const root = createTempRoot()
    expect(() => resolveElectronUserDataDir(appData, `${root}/ bad`)).toThrow(
      /无法解析数据目录的真实路径/,
    )
    const loopA = join(root, 'loop-a')
    const loopB = join(root, 'loop-b')
    if (process.platform !== 'win32') {
      symlinkSync('loop-b', loopA, 'dir')
      symlinkSync('loop-a', loopB, 'dir')
      expect(() => resolveElectronUserDataDir(appData, loopA)).toThrow(
        /无法解析数据目录的真实路径/,
      )
    }
  })
})

describe('自动化评测环境变量的生产边界', () => {
  it('未打包时允许 NIOMA_E2E_USER_DATA_DIR 与真实钥匙串开关', () => {
    const env = { NIOMA_E2E_USER_DATA_DIR: ' /tmp/isolated ', NIOMA_E2E_REAL_KEYCHAIN: '1' }
    expect(resolveAutomationUserDataDir(env, false)).toBe('/tmp/isolated')
    expect(shouldRestoreRealKeychain(env, false)).toBe(true)
  })

  it('打包正式版忽略 NIOMA_E2E_* 开关', () => {
    const env = { NIOMA_E2E_USER_DATA_DIR: '/tmp/isolated', NIOMA_E2E_REAL_KEYCHAIN: '1' }
    expect(resolveAutomationUserDataDir(env, true)).toBeUndefined()
    expect(shouldRestoreRealKeychain(env, true)).toBe(false)
  })

  it('空值与未设置时不覆盖 userData', () => {
    expect(resolveAutomationUserDataDir({ NIOMA_E2E_USER_DATA_DIR: '  ' }, false)).toBeUndefined()
    expect(resolveAutomationUserDataDir({}, false)).toBeUndefined()
    expect(shouldRestoreRealKeychain({}, false)).toBe(false)
  })
})
