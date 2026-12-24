import { atom } from 'jotai'
import {
  MAX_PREVIEW_TABS,
  sanitizePreviewTabs,
  type FileNode,
  type PreviewTabRecord,
  type SessionMode,
} from '@nioma/protocol'

/**
 * 右侧栏文件预览标签状态。
 *
 * 点击文件不再在目录树下方挤出一块内联预览，而是在侧栏顶栏新增一个可关闭的
 * 预览标签，内容占满面板；同一目标重复点击只聚焦既有标签，不会堆出重复项。
 *
 * 标签只存在于内存、不持久化：恢复旧标签时目标文件可能已被删除，或附件/
 * 改动已被撤销，持久化只会留下一排点开就报错的死标签。
 *
 * 标签按作用域隔离：项目文件归属某个项目，附件/生成文件归属某个会话。
 * 切换项目或会话时只改变“当前可见的标签”，其它作用域的标签保留在原处，
 * 切回来仍在，不会把 A 项目的文件带进 B 项目的标签条。
 */

export type PreviewKind = 'project' | 'attachment' | 'generated' | 'reference' | 'workspace'

export interface PreviewTab {
  /** 稳定标识；同一目标重复打开只聚焦，不新增标签。 */
  id: string
  /** 预览来源，决定内容读取方式与失效清理规则。 */
  kind: PreviewKind
  /** 标签标题（文件名或附件名）。 */
  title: string
  /** 完整路径或附件名，用于 title 提示与缺失说明。 */
  label: string
  /** 项目文件所属项目。 */
  projectId?: string
  /** 会话文件（附件、生成文件）所属会话。 */
  sessionId?: string
  /** 项目内相对路径或会话生成文件的相对路径。 */
  path?: string
  /** 附件 ID。 */
  attachmentId?: string
  /** 路径引用 ID（`kind === 'reference'` 时使用）。 */
  referenceId?: string
}

export function fileBaseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

export function projectPreviewTab(projectId: string, path: string): PreviewTab {
  return {
    id: `project\u0000${projectId}\u0000${path}`,
    kind: 'project',
    title: fileBaseName(path),
    label: path,
    projectId,
    path,
  }
}

export function generatedPreviewTab(sessionId: string, path: string): PreviewTab {
  return {
    id: `generated\u0000${sessionId}\u0000${path}`,
    kind: 'generated',
    title: fileBaseName(path),
    label: path,
    sessionId,
    path,
  }
}

/** 通用会话工作目录里的产物（报告等）：内容经主进程 session.readWorkspaceFile 读取。 */
export function workspacePreviewTab(sessionId: string, path: string): PreviewTab {
  return {
    id: `workspace\u0000${sessionId}\u0000${path}`,
    kind: 'workspace',
    title: fileBaseName(path),
    label: path,
    sessionId,
    path,
  }
}

export function attachmentPreviewTab(
  sessionId: string,
  attachmentId: string,
  name: string,
): PreviewTab {
  return {
    id: `attachment\u0000${sessionId}\u0000${attachmentId}`,
    kind: 'attachment',
    title: name,
    label: name,
    sessionId,
    attachmentId,
  }
}

/**
 * 外部路径引用的预览标签。
 *
 * `path` 是相对引用根的 posix 路径（目录引用为空串，文件引用为空串）。
 * 标签按 `引用 ID + 子路径` 去重，同一目录下不同文件各自一个标签。
 */
export function referencePreviewTab(
  sessionId: string,
  referenceId: string,
  subPath: string,
  name: string,
): PreviewTab {
  return {
    id: `reference\u0000${sessionId}\u0000${referenceId}\u0000${subPath}`,
    kind: 'reference',
    title: name,
    label: subPath || name,
    sessionId,
    referenceId,
    path: subPath,
  }
}

/** 当前可见范围：Agent 模式看当前项目的文件 + 当前会话的文件。 */
export interface PreviewScope {
  mode: SessionMode
  projectId: string | null
  sessionId: string | null
}

/** 标签是否属于当前范围。不属于的标签仍然保留，只是不在标签条里显示。 */
export function isPreviewInScope(tab: PreviewTab, scope: PreviewScope): boolean {
  if (tab.kind === 'project') {
    // Chat 模式没有项目文件入口，项目标签也不该冒出来。
    return scope.mode === 'agent' && scope.projectId !== null && tab.projectId === scope.projectId
  }
  return scope.sessionId !== null && tab.sessionId === scope.sessionId
}

/** 当前范围下应显示的标签，保持全局打开顺序。 */
export function visiblePreviewTabs(tabs: PreviewTab[], scope: PreviewScope): PreviewTab[] {
  return tabs.filter((tab) => isPreviewInScope(tab, scope))
}

/**
 * 作用域标识，用于记住“离开这个项目/会话时看的是哪个标签”。
 * 项目与会话都能独立记忆，因此两者都要进 key。
 */
export function previewContextKey(scope: PreviewScope): string {
  return [scope.mode, scope.projectId ?? '', scope.sessionId ?? ''].join('\u0000')
}

/** 打开标签：已存在同 id 时保留原顺序、只刷新元数据，否则追加到末尾。 */
export function openPreviewTab(tabs: PreviewTab[], tab: PreviewTab): PreviewTab[] {
  const index = tabs.findIndex((item) => item.id === tab.id)
  if (index === -1) return [...tabs, tab]
  return tabs.map((item, current) => (current === index ? tab : item))
}

/** 关闭单个标签；不存在时返回原数组，避免无意义的重渲染。 */
export function closePreviewTab(tabs: PreviewTab[], id: string): PreviewTab[] {
  const next = tabs.filter((tab) => tab.id !== id)
  return next.length === tabs.length ? tabs : next
}

/**
 * 按存活条件清理标签：`keep` 返回 false 的标签会被移除。
 * 返回值与原数组相同时表示无需更新。
 */
export function removePreviewTabs(
  tabs: PreviewTab[],
  keep: (tab: PreviewTab) => boolean,
): PreviewTab[] {
  const next = tabs.filter(keep)
  return next.length === tabs.length ? tabs : next
}

/**
 * 关闭标签后应该激活哪个标签。
 * 原激活项仍在则保持不变；否则回落到最近的剩余标签，没有剩余标签时回到固定 Tab。
 */
export function nextActivePreviewId(
  tabs: PreviewTab[],
  activeId: string | null,
): string | null {
  if (activeId && tabs.some((tab) => tab.id === activeId)) return activeId
  return tabs.at(-1)?.id ?? null
}

/** 目录树里仍然存在的文件路径集合，用于判断项目预览标签是否还有目标。 */
export function collectFilePaths(nodes: FileNode[], into: Set<string> = new Set()): Set<string> {
  for (const node of nodes) {
    if (node.type === 'dir') collectFilePaths(node.children ?? [], into)
    else into.add(node.path)
  }
  return into
}

/** 首帧恢复的预览标签：模块加载时只算一次，两个 atom 共用同一份。 */
const restoredPreview = restoredPreviewTabs()

/** 当前打开的预览标签（内存态，初值来自 ui.json 里存的文件型标签）。 */
export const previewTabsAtom = atom<PreviewTab[]>(restoredPreview)

/**
 * 当前激活的预览标签；null 表示正文显示固定 Tab 的内容。
 *
 * 启动时先停在最后打开的那个标签上：它通常就属于恢复出来的项目/会话，
 * 若不在当前作用域，面板会自然回落到固定 Tab，不会显示别的项目的文件。
 */
export const activePreviewIdAtom = atom<string | null>(restoredPreview.at(-1)?.id ?? null)

/**
 * 存盘形式与运行时标签的互转。
 *
 * 写盘只保留文件型标签（项目文件/生成文件）的关键字段，读盘时重新推出 id、标题与
 * 标签名；附件与引用标签的 id 是会话内瞬时句柄，不参与恢复。
 */
export function serializePreviewTabs(tabs: readonly PreviewTab[]): PreviewTabRecord[] {
  const records: PreviewTabRecord[] = []
  for (const tab of tabs) {
    if (tab.kind === 'project' && tab.projectId && tab.path) {
      records.push({ kind: 'project', projectId: tab.projectId, path: tab.path })
      continue
    }
    if (tab.kind === 'generated' && tab.sessionId && tab.path) {
      records.push({ kind: 'generated', sessionId: tab.sessionId, path: tab.path })
    }
  }
  // 超出上限时留最近打开的那一批（列表按打开顺序）。
  return records.slice(-MAX_PREVIEW_TABS)
}

/** 把存盘的记录还原成标签；脏数据交给协议的清洗函数拦。 */
export function restorePreviewTabs(records: unknown): PreviewTab[] {
  return sanitizePreviewTabs(records).map((record) =>
    record.kind === 'project'
      ? projectPreviewTab(record.projectId ?? '', record.path)
      : generatedPreviewTab(record.sessionId ?? '', record.path),
  )
}

/** 首帧之前由 preload 带下来的界面偏好；测试环境（无 window）下为 undefined。 */
function restoredPreviewTabs(): PreviewTab[] {
  if (typeof window === 'undefined') return []
  return restorePreviewTabs(window.nioma?.ui?.bootstrap?.()?.previewTabs)
}

/** 每个作用域上次激活的标签：切走再切回来时，标签条与正文都回到原位。
 * 只在内存里（会话本身会失效），不写盘。
 */
export const previewActiveByContextAtom = atom<Map<string, string | null>>(new Map())

/** 打开（或聚焦）一个预览标签。 */
export const openPreviewTabAtom = atom(null, (get, set, tab: PreviewTab) => {
  set(previewTabsAtom, openPreviewTab(get(previewTabsAtom), tab))
  set(activePreviewIdAtom, tab.id)
})

/** 关闭预览标签，必要时把激活项交给剩余标签。 */
export const closePreviewTabAtom = atom(null, (get, set, id: string) => {
  const remaining = closePreviewTab(get(previewTabsAtom), id)
  if (remaining === get(previewTabsAtom)) return
  set(previewTabsAtom, remaining)
  if (get(activePreviewIdAtom) === id) {
    set(activePreviewIdAtom, nextActivePreviewId(remaining, null))
  }
})

/** 切回固定 Tab：正文显示目录/改动/记忆/待办，预览标签仍保留在顶栏。 */
export const activatePreviewTabAtom = atom(null, (_get, set, id: string) => {
  set(activePreviewIdAtom, id)
})

export const clearActivePreviewAtom = atom(null, (_get, set) => {
  set(activePreviewIdAtom, null)
})

/**
 * 按存活条件清理预览标签。
 *
 * 删除文件、撤销改动、切换项目/会话之后统一走这里：死标签必须消失，
 * 否则用户会点进一个永远报错的预览。
 */
export const prunePreviewTabsAtom = atom(
  null,
  (get, set, keep: (tab: PreviewTab) => boolean) => {
    const current = get(previewTabsAtom)
    const remaining = removePreviewTabs(current, keep)
    if (remaining === current) return
    set(previewTabsAtom, remaining)
    const activeId = get(activePreviewIdAtom)
    if (!activeId || !remaining.some((tab) => tab.id === activeId)) {
      set(activePreviewIdAtom, nextActivePreviewId(remaining, null))
    }
  },
)
