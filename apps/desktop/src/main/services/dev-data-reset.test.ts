import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { backupStamp, isProductionConfigDir, resetDevData } from './dev-data-reset'

let tempDir: string | null = null

function makeHome(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-reset-'))
  return tempDir
}

/** 造一份“已配置过”的数据目录：渠道文件 + 子目录。 */
function seedConfigDir(root: string): string {
  const dir = join(root, '.nioma-dev')
  mkdirSync(join(dir, 'sessions'), { recursive: true })
  writeFileSync(join(dir, 'channels.json'), '{"version":1,"channels":[]}')
  writeFileSync(join(dir, 'sessions', 'a.json'), '{}')
  return dir
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('dev data reset', () => {
  it('renames the config dir aside and keeps its content', () => {
    const root = makeHome()
    const dir = seedConfigDir(root)
    const now = new Date(2026, 11, 8, 16, 5, 30)

    const result = resetDevData({ configDir: dir, now })

    expect(result.cleared).toBe(dir)
    expect(result.backupPath).toBe(`${dir}.bak-20261208-160530`)
    // 原目录消失，下次启动才会是首次安装状态。
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(join(result.backupPath!, 'channels.json'))).toBe(true)
    expect(readFileSync(join(result.backupPath!, 'sessions', 'a.json'), 'utf8')).toBe('{}')
  })

  it('never reuses a backup name within the same second', () => {
    const root = makeHome()
    const dir = seedConfigDir(root)
    const now = new Date(2026, 11, 8, 16, 5, 30)

    const first = resetDevData({ configDir: dir, now })
    seedConfigDir(root)
    const second = resetDevData({ configDir: dir, now })

    expect(second.backupPath).toBe(`${dir}.bak-20261208-160530-2`)
    expect(existsSync(first.backupPath!)).toBe(true)
    expect(existsSync(second.backupPath!)).toBe(true)
  })

  it('purges without leaving a backup', () => {
    const root = makeHome()
    const dir = seedConfigDir(root)

    const result = resetDevData({ configDir: dir, mode: 'purge' })

    expect(result).toEqual({ cleared: dir, backupPath: null })
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(`${dir}.bak-${backupStamp(new Date())}`)).toBe(false)
  })

  it('treats a missing directory as already fresh', () => {
    const root = makeHome()
    expect(resetDevData({ configDir: join(root, '.nioma-dev') })).toEqual({
      cleared: null,
      backupPath: null,
    })
  })

  it('refuses the production config dir unless allowed explicitly', () => {
    const root = makeHome()
    const dir = join(root, '.nioma')
    mkdirSync(dir)
    writeFileSync(join(dir, 'channels.json'), '{}')

    expect(() => resetDevData({ configDir: dir })).toThrow(/正式安装的数据目录/)
    expect(existsSync(join(dir, 'channels.json'))).toBe(true)

    const result = resetDevData({ configDir: dir, allowProduction: true })
    expect(existsSync(result.backupPath!)).toBe(true)
  })

  it('refuses the home dir and filesystem root', () => {
    expect(() => resetDevData({ configDir: homedir() })).toThrow(/不是应用的数据目录/)
    expect(() => resetDevData({ configDir: '/', allowProduction: true })).toThrow(
      /不是应用的数据目录/,
    )
  })

  it('detects the production dir by name', () => {
    expect(isProductionConfigDir('/home/someone/.nioma')).toBe(true)
    expect(isProductionConfigDir('/home/someone/.nioma-dev')).toBe(false)
    expect(isProductionConfigDir('/home/someone/.nioma.bak-20261208-160530')).toBe(false)
    expect(basename('/home/someone/.nioma')).toBe('.nioma')
  })
})
