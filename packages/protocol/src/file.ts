import type { FileMedia } from './media'

export interface FileNode {
  name: string
  path: string
  type: 'file' | 'dir'
  children?: FileNode[]
  /** 引用工作区根节点对应的 ProjectLinkedRoot.id；子节点不重复携带。 */
  linkId?: string
  /** 引用根节点的权限：read = 只读引用，write = 已人工授权读写。 */
  linkMode?: 'read' | 'write'
  /** 引用根当前是否可达；false 时没有 children。 */
  linkAvailable?: boolean
  /** 引用待重新授权（跨安装恢复后）：不读取目录内容，需用户逐项授权。 */
  linkAuthorizationPending?: boolean
}

export interface FilePreview {
  path: string
  content: string
  truncated: boolean
  binary: boolean
  /**
   * 二进制里的图片/视频/音频：content 为空，由 `nioma-media://` 协议流式读取。
   * 见 ./media.ts。
   */
  media?: FileMedia
}

export const FILE_IPC = {
  TREE: 'files:tree',
  READ: 'files:read',
  CREATE: 'files:create',
  DELETE: 'files:delete',
  IMPORT: 'files:import',
  IMPORT_DIR: 'files:import-dir',
  IMPORT_PATHS: 'files:import-paths',
  /** 改相对路径：改末段即重命名，改目录即移动。返回新的相对路径。 */
  MOVE: 'files:move',
  /** 用系统默认程序打开项目内的文件。 */
  OPEN: 'files:open',
  /** 在系统文件管理器里定位文件（选中它）；目录则直接打开。 */
  OPEN_IN_FILE_MANAGER: 'files:open-in-file-manager',
  /**
   * HTML 页面的预览地址。走 `nioma-page://` 协议，返回带一次性 token 的 URL，
   * 渲染层放进 sandbox iframe 就能看到渲染结果，相对 CSS/JS 也正常解析。
   * token 1 小时过期，重读时重新取一次即可。
   */
  PAGE_URL: 'files:page-url',
} as const

/**
 * main → renderer 推送通道：项目目录在磁盘上被改动（文件管理器里删除/新增/改名、
 * 外部编辑器保存、切换 git 分支），渲染层据此重拉目录树。
 * 与 FILE_IPC 分开：FILE_IPC 全是 `ipcMain.handle` 的请求响应通道。
 */
export const FILE_PUSH = {
  CHANGED: 'files:changed',
} as const

/** 一次目录变更通知。渲染层只需要“该刷新了”和大致哪些路径变了。 */
export interface FileChangeNotice {
  projectId: string
  /** 项目内的相对路径（posix 风格）。空数组表示只知道有变化，拿不到具体路径。 */
  paths: string[]
}
