/**
 * 会话级外部路径引用。
 *
 * 引用只保存 realpath 归一化后的绝对路径，不复制内容：大文件与文件夹走这条通道，
 * 文件名与权限都由主进程在每次列表刷新时探测，不落盘（权限随时可能变化）。
 */

export type ReferenceKind = 'file' | 'dir'

/** 每个会话最多引用的路径条数。主进程与渲染层共用同一上限。 */
export const MAX_REFERENCES = 20

/** 磁盘权限快照。`list` / `tree` 返回时探测，不持久化。 */
export interface FsAccess {
  readable: boolean
  writable: boolean
  /**
   * POSIX 可执行位。
   * - 文件：是否 `chmod +x`。
   * - 目录：实际含义是「可进入（traverse）」，不是能运行。
   * - Windows：恒为 null，`X_OK` 在该平台等价于 `F_OK`，测不出真实可执行性。
   */
  executable: boolean | null
}

export interface SessionReference {
  /** 稳定 id，便于列表 diff 与预览标签定位。 */
  id: string
  /** realpath 归一化后的绝对路径；渲染层只用于展示，不用于访问判定。 */
  path: string
  /** 展示名：路径的 basename。 */
  name: string
  kind: ReferenceKind
  createdAt: number
  /** 列表刷新时的存在性探测结果，不落盘。 */
  available?: boolean
  /** 列表刷新时的磁盘权限探测结果，不落盘。 */
  permissions?: FsAccess
}

/** 注入本轮提示词的引用声明；只含存在且可读的条目。 */
export interface ReferencePathInfo {
  path: string
  kind: ReferenceKind
  name: string
}

/** 引用目录展开一级的条目：路径相对引用根，带权限快照。 */
export interface ReferenceTreeEntry {
  name: string
  /** 相对引用根的 posix 路径，可直接回传给 `references:preview`。 */
  path: string
  type: ReferenceKind
  permissions: FsAccess
}

export const REFERENCE_IPC = {
  LIST: 'references:list',
  /** 主进程原生选择器；路径不经渲染层。 */
  PICK: 'references:pick',
  /** 拖拽路径；主进程必须全量校验后才落库。 */
  ADD_PATHS: 'references:addPaths',
  REMOVE: 'references:remove',
  /** 展开引用目录的一级。 */
  TREE: 'references:tree',
  /** 读取引用文件内容。 */
  PREVIEW: 'references:preview',
  /** 在系统文件管理器里定位引用路径；目录则直接打开。 */
  OPEN_IN_FILE_MANAGER: 'references:openInFileManager',
} as const

export type ReferenceIpcChannel = (typeof REFERENCE_IPC)[keyof typeof REFERENCE_IPC]
