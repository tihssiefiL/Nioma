import { atom } from 'jotai'
import type { AppView } from '../lib/app-commands'

/**
 * 应用级视图。
 *
 * 从 `App` 的局部 state 提到 atom：需求分析入口在弹窗里发现「没有可用专家」时，
 * 需要直接把用户送到设置页的专家分区，而弹窗与设置页分处两棵子树。用 prop 一路
 * 透传会把「设置入口」变成每个中间组件都要知道的参数。
 */
export const appViewAtom = atom<AppView>('chat')

/**
 * 需求分析弹窗是否打开。
 *
 * 从 `SessionList` 的局部 state 提出来：菜单/快捷键命令在 `useAppCommands`
 * 里分发，和侧栏不在同一棵子树，没有 atom 就只能靠 prop 一路透传。
 */
export const analysisStartOpenAtom = atom<boolean>(false)

/** 设置页分区；支持从别处（如专家空状态）直达某个分区。 */
export type SettingsSection =
  | 'appearance'
  | 'shortcuts'
  | 'sound'
  | 'channels'
  | 'git'
  | 'mcp'
  | 'memory'
  | 'experts'
  | 'skills'
  | 'schedule'
  | 'about'
  | 'diagnostics'
  | 'ui'

export const settingsSectionAtom = atom<SettingsSection>('appearance')
