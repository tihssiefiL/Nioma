import { atom } from 'jotai'
import type { LibraryEntryKind, LibraryScopeKind } from '@nioma/protocol'

/**
 * 一次性「把库内条目插入当前输入框」请求：由任务库面板或提示词菜单发出，
 * ChatComposer 消费（它掌握草稿、附件与选区）。
 */
export interface LibraryInsertRequest {
  seq: number
  entryId: string
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  /** 双斜线触发时替换的正文范围；缺省为追加到末尾。 */
  replace?: { start: number; end: number }
}

export const libraryInsertRequestAtom = atom<LibraryInsertRequest | null>(null)

/** 一次性「新会话执行任务」请求：由任务库发出，ChatView 消费（它掌握发送链路）。 */
export interface LibraryRunRequest {
  seq: number
  taskId: string
  projectId: string
  title: string
}

export const libraryRunRequestAtom = atom<LibraryRunRequest | null>(null)

/** 输入框工具栏「提示词」入口打开的模板面板。 */
export const promptLibraryOpenAtom = atom(false)

/** 输入框里 `//` 触发后选中的模板内容交给 ChatComposer 合并（与插入请求共用消费路径）。 */
export interface PromptPickState {
  query: string
  at: number
  end: number
}

let sequence = 0
export function nextLibraryRequestSeq(): number {
  sequence += 1
  return sequence
}
