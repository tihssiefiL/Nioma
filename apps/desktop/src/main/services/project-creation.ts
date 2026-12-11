import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'

/** 名称长度上限：够放「nioma-desktop-实验分支」这类名字，又不至于把侧栏撑坏。 */
export const MAX_PROJECT_NAME_LENGTH = 64

/** Windows 保留设备名：同名目录会被系统拒绝或行为异常，一律不允许。 */
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** 目录名里不能出现的字符：路径分隔符 + Windows 非法字符 + 控制字符。 */
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/

/**
 * 校验用户填写的项目名称，返回去掉首尾空白后的结果。
 *
 * 只做“能不能安全地当一个目录名”的检查，不改写用户输入：把 `a/b` 悄悄变成 `a-b`
 * 会让用户以为自己的名称被接受了，实际磁盘上叫别的名字。
 */
export function validateProjectName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name) throw new Error('请输入项目名称')
  if (name.length > MAX_PROJECT_NAME_LENGTH) {
    throw new Error(`项目名称不能超过 ${MAX_PROJECT_NAME_LENGTH} 个字符`)
  }
  if (name === '.' || name === '..') throw new Error('项目名称不能是 . 或 ..')
  if (ILLEGAL_NAME_CHARS.test(name)) {
    throw new Error('项目名称不能包含 \\ / : * ? " < > | 等字符')
  }
  // Windows 会静默去掉结尾的句点与空格，导致磁盘上的目录名与显示名不一致。
  if (/[. ]$/.test(name)) throw new Error('项目名称不能以句点或空格结尾')
  if (WINDOWS_RESERVED_NAMES.test(name)) throw new Error('该名称是 Windows 保留名称，请换一个')
  return name
}

/**
 * 不选位置时的默认父目录：`<配置目录>/projects`（开发态是 `~/.nioma-dev/projects`）。
 *
 * 放在应用自己的目录下而不是主目录根部：项目是应用建的，用户没指定位置时就不该
 * 往主目录里随手扔文件夹。
 */
export function defaultProjectsRoot(): string {
  return join(getConfigDir(), 'projects')
}

/**
 * 在 `parent` 下创建以 `name` 命名的空目录，返回新目录的绝对路径。
 *
 * 默认不递归建父目录：用户选的位置应当已经存在，它消失就应当报错而不是顺手造出
 * 一串目录。`createParent` 供默认位置使用——那是应用自己的目录，可以按需创建。
 */
export function createProjectFolder(
  parent: string,
  rawName: unknown,
  options: { createParent?: boolean } = {},
): { name: string; root: string } {
  const name = validateProjectName(rawName)

  if (!existsSync(parent) && options.createParent) {
    try {
      mkdirSync(parent, { recursive: true })
    } catch {
      throw new Error(`无法创建项目目录，请检查访问权限：${parent}`)
    }
  }

  if (!existsSync(parent) || !lstatSync(parent).isDirectory()) {
    throw new Error('选择的位置不存在，请重新选择')
  }

  const root = join(parent, name)
  if (existsSync(root)) {
    throw new Error(`「${name}」已存在，请换一个项目名称，或改用「从已有文件夹创建」`)
  }

  try {
    mkdirSync(root)
  } catch {
    throw new Error(`无法在所选位置创建项目文件夹，请检查访问权限：${parent}`)
  }

  return { name, root }
}
