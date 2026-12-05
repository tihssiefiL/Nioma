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
  CREATE: 'files:create',
  DELETE: 'files:delete',
  IMPORT: 'files:import',
  IMPORT_DIR: 'files:import-dir',
  IMPORT_PATHS: 'files:import-paths',
} as const
