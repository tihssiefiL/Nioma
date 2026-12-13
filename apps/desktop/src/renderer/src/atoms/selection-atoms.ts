import { atom } from 'jotai'
import type { SelectionRestore } from '@nioma/protocol'
import { startupSelection } from '../lib/startup-restore'

/**
 * 当前视图记忆：上次/此刻正在看的模式、项目、会话。
 *
 * 初值来自 preload 首帧带下来的 ui.json（`startupSelection()`），之后由 `App` 在
 * 三个选择变化时更新并写回主进程。放在 atom 而不是只在 `App` 里留 ref：侧栏的两个
 * 列表（项目、会话）都要用它做启动恢复，它们与 `App` 不在同一棵子树。
 *
 * 与「当前选中项」是两件事：用户停在「新对话」空状态时，当前会话是 null，
 * 而记忆里仍然保留他最后看过的那条会话——否则这个记忆就没有意义了。
 */
export const selectionMemoryAtom = atom<SelectionRestore | null>(startupSelection())
