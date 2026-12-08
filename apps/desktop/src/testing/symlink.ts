import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let cached: boolean | null = null

/**
 * 仅用于测试：探测当前环境能否创建符号链接。
 *
 * Windows 上创建 symlink 需要开发者模式或管理员权限，否则 `symlinkSync`
 * 抛 EPERM。依赖 symlink 的用例应该用 `it.skipIf(!canCreateSymlink())`
 * 声明前置条件，而不是把环境权限问题当成代码缺陷。
 */
export function canCreateSymlink(): boolean {
  if (cached !== null) return cached

  const dir = mkdtempSync(join(tmpdir(), 'nioma-symlink-'))
  try {
    writeFileSync(join(dir, 'target.txt'), 'x')
    symlinkSync(join(dir, 'target.txt'), join(dir, 'link.txt'))
    cached = true
  } catch {
    cached = false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  return cached
}
