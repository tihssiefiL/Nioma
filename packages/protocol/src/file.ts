export interface FileNode {
  name: string
  path: string
  type: 'file' | 'dir'
  children?: FileNode[]
}

export interface FilePreview {
  path: string
  content: string
  truncated: boolean
  binary: boolean
}

export const FILE_IPC = {
  TREE: 'files:tree',
  READ: 'files:read',
} as const
