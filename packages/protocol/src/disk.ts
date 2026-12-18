export const DISK_IPC = { scan: 'disk:scan', open: 'disk:open', reveal: 'disk:reveal', trash: 'disk:trash', undo: 'disk:undo', openTrash: 'disk:open-trash' } as const

export interface DiskFile {
  fileId: string
  path: string
  bytes: number
  modified: number
  source: '生成文件' | '附件' | '会话数据' | '工具缓存' | '终端日志'
  trashId?: string
}

export interface DiskGroup {
  projectId: string
  project: string
  sessionId: string
  title: string
  files: DiskFile[]
}

export interface DiskReport {
  groups: DiskGroup[]
  skipped: number
}

export interface DiskTrashResult {
  moved: number
  bytes: number
  undoId?: string
}
