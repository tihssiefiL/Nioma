/**
 * 终端界面的轻量元数据原子。
 *
 * 只存项目 → 标签顺序、当前标签、展开状态与每个标签的名称/状态/未读标记；
 * 绝不把输出写进 atom 或 React state —— 屏幕与滚动历史由 terminal-manager
 * 里的 xterm 实例持有（见实施文档 3.1）。
 */
import { atom } from 'jotai'
import {
  TERMINAL_DEFAULT_HEIGHT,
  type ProfileId,
  type TerminalShellPrefs,
  type TerminalState,
  type UiBootstrap,
} from '@nioma/protocol'

export interface TerminalTabMeta {
  id: string
  projectId: string
  profileId: ProfileId
  /** Shell 显示名（来自 profiles()），用于默认标签名。 */
  shellLabel: string
  cwdRel: string
  createdAt: number
  /** 项目内稳定序号（从 1 开始），不因前面标签关闭而变化。 */
  seq: number
  /** 显示名称：默认「Shell 名 序号」，用户重命名后为自定义名。 */
  name: string
  customName: boolean
  state: TerminalState
  /** 退出码或错误说明（可直接展示，不含命令/路径/输出）。 */
  detail: string | null
  /** 首次出现后台输出时的未读标记。 */
  unread: boolean
  /** 页面重载等情况下残留的记录：本页没有对应屏幕，只能结束或重试。 */
  orphan?: boolean
}

/** 标签元数据：id → meta。 */
export const terminalMetaAtom = atom<Record<string, TerminalTabMeta>>({})

/** 项目 → 标签顺序。 */
export const terminalTabsAtom = atom<Record<string, string[]>>({})

/** 项目 → 当前选中标签 id。 */
export const terminalActiveAtom = atom<Record<string, string | null>>({})

/** 项目 → 底部终端面板是否展开。 */
export const terminalExpandedAtom = atom<Record<string, boolean>>({})

/** 底部终端面板是否最大化（保留左栏，不卸载对话与 Git 审阅内容）。 */
export const terminalMaximizedAtom = atom<boolean>(false)

/** 协调流程中正在等待用户确认的范围（用于禁用重复操作按钮）。 */
export const terminalConfirmPendingAtom = atom<boolean>(false)

/** 快捷键请求打开当前标签的搜索框（Cmd+F / Ctrl+Shift+F）。 */
export const terminalSearchRequestAtom = atom<{ id: string; at: number } | null>(null)

function preloadedPrefs(): UiBootstrap | undefined {
  if (typeof window === 'undefined') return undefined
  return window.nioma?.ui?.bootstrap?.()
}

/** 底部终端面板高度（px）；走 ui.json，重启后保持。 */
export const terminalHeightAtom = atom<number>(
  preloadedPrefs()?.terminalHeight ?? TERMINAL_DEFAULT_HEIGHT,
)

/** 按平台区分的默认 Shell 偏好。 */
export const terminalShellPrefsAtom = atom<TerminalShellPrefs>(
  preloadedPrefs()?.terminalShell ?? {},
)

/** 当前项目的标签元数据（按顺序），纯函数便于测试。 */
export function projectTabs(
  meta: Record<string, TerminalTabMeta>,
  tabs: Record<string, string[]>,
  projectId: string | null,
): TerminalTabMeta[] {
  if (!projectId) return []
  const ids = tabs[projectId] ?? []
  return ids
    .map((id) => meta[id])
    .filter((item): item is TerminalTabMeta => item !== undefined)
}

/** 存活（未确认结束）的标签数量：协调确认弹窗与状态栏提示使用。 */
export function activeTabCount(meta: Record<string, TerminalTabMeta>): number {
  return Object.values(meta).filter(
    (item) => item.state === 'starting' || item.state === 'running' || item.state === 'closing',
  ).length
}
