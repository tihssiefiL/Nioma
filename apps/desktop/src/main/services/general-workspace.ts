import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describeError } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { isInsideBase, toReal } from './workspace'

/**
 * 通用助手（未绑定项目）的工作目录。
 *
 * 每个通用会话一个独立目录：`<应用数据根>/workspaces/general/<sessionId>/`。
 * 同一会话重启后复用；分叉使用新会话自己的目录。它绝不存在「回退到进程 cwd 或
 * 用户主目录」的分支——创建失败就报错，宁可这一轮跑不起来，也不能把文件写到
 * 谁都预料不到的位置。
 */

/** 会话 ID 只接受文件系统安全字符，杜绝 `..`、路径分隔符与空段。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

export function generalWorkspaceRoot(): string {
  return join(getConfigDir(), 'workspaces', 'general')
}

export function assertGeneralSessionId(sessionId: string): string {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(describeError('GENERAL_WORKSPACE_FAILED', '会话 ID 不能用作目录名'))
  }
  return sessionId
}

/** 计算并校验通用会话工作目录的真实路径（不创建）。 */
export function generalWorkspacePath(sessionId: string): string {
  const root = toReal(generalWorkspaceRoot())
  const dir = join(root, assertGeneralSessionId(sessionId))
  const real = toReal(dir)
  // 符号链接 / 越界校验：解析后的目录必须仍在该根之下。
  if (!isInsideBase(real, root)) {
    throw new Error(describeError('GENERAL_WORKSPACE_FAILED', '工作目录解析后越出通用工作区根目录'))
  }
  return real
}

/** 按需创建并返回通用会话工作目录。创建失败直接抛错，不回退。 */
export function ensureGeneralWorkspace(sessionId: string): string {
  const dir = generalWorkspacePath(sessionId)
  try {
    mkdirSync(dir, { recursive: true })
  } catch (cause) {
    throw new Error(
      describeError(
        'GENERAL_WORKSPACE_FAILED',
        cause instanceof Error ? cause.message : String(cause),
      ),
    )
  }
  const real = toReal(dir)
  if (!isInsideBase(real, toReal(generalWorkspaceRoot()))) {
    throw new Error(describeError('GENERAL_WORKSPACE_FAILED', '工作目录解析后越出通用工作区根目录'))
  }
  return real
}
