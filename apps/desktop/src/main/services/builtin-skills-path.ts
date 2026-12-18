/**
 * 内置资源目录（技能 / 插件）的定位。
 *
 * `app.getAppPath()` 在未打包、且以「主文件路径」启动时（`electron out/main/index.js`，
 * e2e 与脚本都这么做）返回的是 `out/main` 而不是应用根目录 —— 直接拼
 * `resources/skills` 会指向不存在的目录，内置技能被静默扫空。
 *
 * 这里向上回溯到真正的应用根（含 package.json 的那层），找不到再退回原推导结果，
 * 让打包态行为完全不变。纯函数便于单测，不 import Electron。
 */

import { statSync } from 'node:fs'
import { dirname, join, parse, resolve } from 'node:path'

/**
 * 从 appPath 向上找 `resources/<name>` 真实存在的目录。
 *
 * @param appPath `app.getAppPath()` 的返回值
 * @param isPackaged 打包态下 appPath 已经是应用根，不做回溯
 */
function resolveBuiltinResourceDir(
  resourceName: string,
  appPath: string,
  isPackaged: boolean,
  resourcesPath?: string,
): string {
  if (isPackaged) return join(resourcesPath ?? join(appPath, '..'), resourceName)

  const naive = join(appPath, 'resources', resourceName)
  if (isDirectory(naive)) return naive

  // 向上最多 4 层：out/main → out → apps/desktop（含 resources/<name>）。
  let current = resolve(appPath)
  const root = parse(current).root
  for (let depth = 0; depth < 4 && current !== root; depth += 1) {
    const candidate = join(current, 'resources', resourceName)
    if (isDirectory(candidate)) return candidate
    current = dirname(current)
  }

  return naive
}

/** 内置技能目录（`resources/skills`，只读）。 */
export function resolveBuiltinSkillsDir(appPath: string, isPackaged: boolean, resourcesPath?: string): string {
  return resolveBuiltinResourceDir('skills', appPath, isPackaged, resourcesPath)
}

/** 内置插件目录（`resources/plugins`，只读）。 */
export function resolveBuiltinPluginsDir(appPath: string, isPackaged: boolean, resourcesPath?: string): string {
  return resolveBuiltinResourceDir('plugins', appPath, isPackaged, resourcesPath)
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
