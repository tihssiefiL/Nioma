export interface ProjectInfo {
  id: string
  name: string
  root: string
  createdAt: number
  updatedAt: number
  lastSessionId?: string
}

export interface SessionInfo {
  id: string
  projectId: string
  title: string
  channelId: string
  modelId: string
  status: 'idle' | 'running' | 'archived'
  createdAt: number
  updatedAt: number
}

export const PROJECT_IPC = {
  LIST: 'projects:list',
  ADD: 'projects:add',
  REMOVE: 'projects:remove',
} as const
