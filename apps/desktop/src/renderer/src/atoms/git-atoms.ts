import { atom } from 'jotai'
import type { GitStatus } from '@nioma/protocol'

export const repoStatusAtom = atom<{ project: string; status: GitStatus } | null>(null)

export type GitShortcut =
  | { kind: 'workspace' | 'branches' | 'fetch' | 'pull' | 'push' | 'refresh' }
  | { kind: 'checkout'; branch: string }
  | { kind: 'conflict'; path: string }

export const gitPageAtom = atom<'工作区' | '历史' | '分支'>('工作区')
export const gitShortcutAtom = atom<{ project: string; target: GitShortcut } | null>(null)
export const gitBusyProjectAtom = atom<string | null>(null)

// 保留每个项目当前选择的 Git 目标，供面板与状态栏共用。
export const gitTargetsAtom = atom<Record<string, string>>({})
