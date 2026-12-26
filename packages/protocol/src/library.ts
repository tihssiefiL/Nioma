/**
 * 任务库与提示词模板的共享协议。
 *
 * 一套内容结构（SavedContent）同时承载「待执行任务」与「提示词模板」：
 * 正文保留原始空白与换行，引用按出现位置绑定到稳定 ID，独立附件固化为库内资源。
 * 物理资源路径只在主进程可见，渲染层只接触受控 ID 与资源元信息。
 */

export const LIBRARY_ENTRY_KINDS = ['task', 'template'] as const
export type LibraryEntryKind = (typeof LIBRARY_ENTRY_KINDS)[number]

export const LIBRARY_SCOPES = ['project', 'global'] as const
export type LibraryScopeKind = (typeof LIBRARY_SCOPES)[number]

export const SAVED_CONTENT_VERSION = 1 as const

export const LIBRARY_ASSET_KINDS = ['image', 'file', 'text'] as const
export type LibraryAssetKind = (typeof LIBRARY_ASSET_KINDS)[number]

export const LIBRARY_ASSET_SOURCES = ['paste', 'upload', 'generated', 'quote', 'project'] as const
export type LibraryAssetSource = (typeof LIBRARY_ASSET_SOURCES)[number]

/** 库内独立资源：粘贴/上传的图片与文档、从来源会话复制的生成文件。 */
export interface LibraryAsset {
  id: string
  name: string
  mimeType: string
  size: number
  kind: LibraryAssetKind
  source: LibraryAssetSource
  createdAt: number
}

export type SavedRefSource = 'project' | 'generated' | 'external' | 'asset' | 'quote'

interface SavedRefBase {
  /** 稳定引用 ID：同一条目内唯一，与出现位置无关。 */
  id: string
  /** 正文里的标记原文（含 `@`）。 */
  token: string
  /** 按 JS 字符串偏移计算的正文区间 [start, end)。 */
  start: number
  end: number
}

export type SavedRef =
  | (SavedRefBase & { source: 'project'; path: string; dir: boolean })
  | (SavedRefBase & { source: 'generated'; path: string })
  | (SavedRefBase & { source: 'external'; path: string })
  | (SavedRefBase & { source: 'asset'; assetId: string })
  | (SavedRefBase & { source: 'quote'; text: string })

/** 首版 slots 固定为空；第二版动态参数在这里扩展。 */
export interface SavedContent {
  version: typeof SAVED_CONTENT_VERSION
  body: string
  refs: SavedRef[]
  attachments: LibraryAsset[]
  slots: []
}

export const TASK_RUN_STATUSES = [
  'starting',
  'running',
  'finished',
  'failed',
  'cancelled',
  'unverified',
] as const
export type TaskRunStatus = (typeof TASK_RUN_STATUSES)[number]

/** 一次显式执行记录；同一任务的多次重试各占一条。 */
export interface TaskRun {
  id: string
  /** 去重键：同一 requestId 最多启动一次。 */
  requestId: string
  taskId: string
  entryRevision: number
  sessionId?: string
  turnId?: string
  status: TaskRunStatus
  error?: string
  createdAt: number
  updatedAt: number
}

/** 任务库中的完整条目（任务条目由 ProjectTodoStore 的扩展字段映射而来）。 */
export interface LibraryEntry {
  id: string
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  title: string
  pinned: boolean
  rank: number
  revision: number
  createdAt: number
  updatedAt: number
  content: SavedContent
  /** 仅任务条目：用户手动完成状态（与执行结果无关）。 */
  done?: boolean
  /** 仅任务条目：最近一次显式执行记录。 */
  run?: TaskRun
}

/** 列表摘要：不含正文全文与引用细节。 */
export interface LibraryEntrySummary {
  id: string
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  title: string
  excerpt: string
  pinned: boolean
  rank: number
  revision: number
  createdAt: number
  updatedAt: number
  done?: boolean
  attachmentCount: number
  refCount: number
  run?: TaskRun
  /** 旧版纯文本待办：没有详细内容，只可勾选或删除。 */
  legacy?: boolean
}

export interface LibraryListInput {
  kind?: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  query?: string
}

export interface LibraryScopeRef {
  scope: LibraryScopeKind
  projectId?: string
}

/** 保存时由渲染层提供的引用：路径只用于项目/外部/生成入口。 */
export interface LibrarySaveRefInput {
  source: 'project' | 'generated' | 'external'
  token: string
  path: string
  dir?: boolean
  /** generated 引用需要来源会话授权。 */
  sessionId?: string
}

/** 保存时由渲染层提供的附件引用：只传会话与附件 ID，主进程负责复制。 */
export interface LibraryAttachmentInput {
  token: string
  sessionId: string
  attachmentId: string
}

export interface LibrarySaveInput {
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  /** 省略时由正文首个非空行生成。 */
  title?: string
  /** 正文；使用 copyFromEntry 时可省略。 */
  body?: string
  refs?: LibrarySaveRefInput[]
  attachments?: LibraryAttachmentInput[]
  /** 全局模板：把项目文件复制为库内独立副本（跨项目使用时不带来源项目权限）。 */
  copyProjectFiles?: Array<{ token: string; projectId: string; path: string }>
  /** 更新已有条目时带上 ID 与期望版本。 */
  id?: string
  revision?: number
  /** 更新已有条目时只替换正文与标题：保留既有引用（按标记重算区间）与附件。 */
  preserveContent?: boolean
  /** 与 preserveContent 配合：从条目中移除的资源 ID。 */
  removeAssetIds?: string[]
  /** 另存为（忽略 revision 冲突，生成新条目）。 */
  asCopy?: boolean
  /** 从既有条目复制内容（任务另存为模板、模板另存为任务），两份内容后续互不影响。 */
  copyFromEntry?: { kind: LibraryEntryKind; scope: LibraryScopeKind; projectId?: string; id: string }
}

export interface LibraryMaterializeInput {
  id: string
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  /** 目标会话：所有附件都以它为准。 */
  sessionId: string
  /** 目标上下文：Chat 不提供项目目录访问。 */
  targetMode: 'agent' | 'chat'
  /** 目标会话绑定项目（Agent）。 */
  targetProjectId?: string
  /** 用户确认「移除这些失效项后继续」时传入的 refId 列表。 */
  removeRefs?: string[]
}

export interface LibraryPreparedRef {
  token: string
  kind: 'attachment' | 'project' | 'external'
  /** kind=attachment 时写入目标会话的独立副本。 */
  attachment?: import('./attachment').AttachmentInfo
  path?: string
  dir?: boolean
}

export const LIBRARY_ISSUE_CODES = [
  'MISSING',
  'TYPE_CHANGED',
  'OUTSIDE',
  'FORBIDDEN',
  'TOO_LARGE',
  'UNSUPPORTED',
  'ASSET_MISSING',
] as const
export type LibraryIssueCode = (typeof LIBRARY_ISSUE_CODES)[number]

/** 逐项失效报告：渲染层据此让用户重新选择、移除后继续或取消。 */
export interface LibraryResolveIssue {
  refId?: string
  assetId?: string
  token: string
  code: LibraryIssueCode
  /** 中文说明，直接展示给用户。 */
  message: string
  fixable: 'relink' | 'remove' | 'none'
}

export interface LibraryMaterializeResult {
  text: string
  refs: LibraryPreparedRef[]
  issues: LibraryResolveIssue[]
}

export interface LibraryStartRunInput {
  taskId: string
  requestId: string
  sessionId?: string
  turnId?: string
}

export interface LibraryPreviewInput {
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  entryId: string
  assetId: string
}

export interface LibraryPreviewResult {
  asset: LibraryAsset
  /** 文本类资源直接内联。 */
  text?: string
  /** 图片资源的小图预览（data URL）；大图仍写入目标会话后预览。 */
  dataUrl?: string
  truncated: boolean
}

export const LIBRARY_IPC = {
  LIST: 'library:list',
  GET: 'library:get',
  SAVE: 'library:save',
  REMOVE: 'library:remove',
  RESTORE: 'library:restore',
  SET_PINNED: 'library:setPinned',
  SET_DONE: 'library:setDone',
  REORDER: 'library:reorder',
  PREVIEW_ASSET: 'library:previewAsset',
  MATERIALIZE: 'library:materialize',
  START_RUN: 'library:startRun',
  FINISH_RUN: 'library:finishRun',
} as const

export const LIBRARY_PUSH = {
  CHANGED: 'library:changed',
} as const

/* --- 共享纯函数 ---------------------------------------------------------- */

export function isLibraryEntryKind(value: unknown): value is LibraryEntryKind {
  return value === 'task' || value === 'template'
}

export function isLibraryScopeKind(value: unknown): value is LibraryScopeKind {
  return value === 'global' || value === 'project'
}

export function isSavedRefSource(value: unknown): value is SavedRefSource {
  return (
    value === 'project' ||
    value === 'generated' ||
    value === 'external' ||
    value === 'asset' ||
    value === 'quote'
  )
}

/** 正文首个非空行是最自然的标题；过长时截断。 */
export function libraryTitleFromBody(body: string, fallback = '未命名'): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed
  }
  return fallback
}

/** 摘要：压缩空白后的前 120 字，缺失正文时回落到说明。 */
export function libraryExcerpt(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
}

/**
 * 在正文中找出某个 token 的全部出现位置（精确子串匹配，不做全局替换）。
 * 调用方按出现位置生成/校验 SavedRef 区间。
 */
export function findTokenSpans(body: string, token: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  if (!token) return spans
  let from = 0
  while (from <= body.length - token.length) {
    const index = body.indexOf(token, from)
    if (index < 0) break
    spans.push({ start: index, end: index + token.length })
    from = index + token.length
  }
  return spans
}

/** 校验一个引用区间是否落在正文内并与 token 原文一致。 */
export function isRefSpanValid(body: string, ref: { start: number; end: number; token: string }): boolean {
  if (!Number.isInteger(ref.start) || !Number.isInteger(ref.end)) return false
  if (ref.start < 0 || ref.end > body.length || ref.start >= ref.end) return false
  return body.slice(ref.start, ref.end) === ref.token
}

const ASSET_KIND_SET = new Set<string>(LIBRARY_ASSET_KINDS)
const ASSET_SOURCE_SET = new Set<string>(LIBRARY_ASSET_SOURCES)

function isLibraryAsset(value: unknown): value is LibraryAsset {
  if (typeof value !== 'object' || value === null) return false
  const asset = value as Partial<LibraryAsset>
  return (
    typeof asset.id === 'string' &&
    asset.id.length > 0 &&
    typeof asset.name === 'string' &&
    typeof asset.mimeType === 'string' &&
    typeof asset.size === 'number' &&
    typeof asset.kind === 'string' &&
    ASSET_KIND_SET.has(asset.kind) &&
    typeof asset.source === 'string' &&
    ASSET_SOURCE_SET.has(asset.source) &&
    typeof asset.createdAt === 'number'
  )
}

function isSavedRef(value: unknown, body: string): value is SavedRef {
  if (typeof value !== 'object' || value === null) return false
  const ref = value as Partial<SavedRef> & Record<string, unknown>
  if (typeof ref.id !== 'string' || typeof ref.token !== 'string') return false
  if (
    typeof ref.start !== 'number' ||
    typeof ref.end !== 'number' ||
    !isRefSpanValid(body, { start: ref.start, end: ref.end, token: ref.token })
  ) {
    return false
  }
  switch (ref.source) {
    case 'project':
      return typeof ref.path === 'string' && typeof ref.dir === 'boolean'
    case 'generated':
    case 'external':
      return typeof ref.path === 'string'
    case 'asset':
      return typeof ref.assetId === 'string'
    case 'quote':
      return typeof ref.text === 'string'
    default:
      return false
  }
}

/**
 * 清洗从磁盘读到的内容：非法字段丢弃，返回 null 表示整体不可用（不猜测）。
 * 保存路径始终写合法结构，这里只防旧数据、损坏或手工编辑。
 */
export function sanitizeSavedContent(value: unknown): SavedContent | null {
  if (typeof value !== 'object' || value === null) return null
  const content = value as Partial<SavedContent>
  if (typeof content.body !== 'string') return null
  const body = content.body
  const refs = Array.isArray(content.refs)
    ? content.refs.filter((ref): ref is SavedRef => isSavedRef(ref, body))
    : []
  const attachments = Array.isArray(content.attachments)
    ? content.attachments.filter(isLibraryAsset)
    : []
  return {
    version: SAVED_CONTENT_VERSION,
    body,
    refs,
    attachments,
    slots: [],
  }
}

/** 任务条目的范围归属：`project` 必须带项目 ID，`global` 不允许带。 */
export function normalizeLibraryScope(input: LibraryScopeRef): LibraryScopeRef {
  if (input.scope === 'project') {
    if (typeof input.projectId !== 'string' || !input.projectId) {
      throw new Error('LIBRARY_SCOPE_MISMATCH: 项目范围的条目缺少项目 ID')
    }
    return { scope: 'project', projectId: input.projectId }
  }
  return { scope: 'global' }
}

export function scopeMatches(
  entry: { scope: LibraryScopeKind; projectId?: string },
  scope: LibraryScopeRef,
): boolean {
  if (entry.scope !== scope.scope) return false
  if (entry.scope === 'global') return true
  return entry.projectId === scope.projectId
}

export function isTaskRunStatus(value: unknown): value is TaskRunStatus {
  return typeof value === 'string' && (TASK_RUN_STATUSES as readonly string[]).includes(value)
}
