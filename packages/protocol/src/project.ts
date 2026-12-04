export interface ProjectInfo {
  id: string
  name: string
  root: string
  createdAt: number
  updatedAt: number
  lastSessionId?: string
  /** Project-level persistent reference files (relative paths within root). */
  contextFiles?: string[]
}

/** Agent sessions are bound to a project and get file/command tools;
 *  Chat sessions are pure conversation with no tools and no project binding. */
export type SessionMode = 'agent' | 'chat'

export interface SessionCreateInput {
  mode: SessionMode
  /** Required for agent mode; ignored (stored empty) for chat mode. */
  projectId?: string
}

export interface SessionInfo {
  id: string
  projectId: string
  mode: SessionMode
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
  SET_CONTEXT_FILES: 'projects:setContextFiles',
} as const
