import type { MemoryItem } from './memory'
import type { SkillMeta } from './skill'

export type AgentGrantSource = 'project' | 'session-attachment'

export interface AgentGrant {
  root: string
  mode: 'read' | 'write'
  /** Attachment roots stay separate from project roots in the runtime sandbox. */
  source?: AgentGrantSource
}

export interface ChangedFile {
  path: string
  added: number
  removed: number
  /** Unified diff captured at turn completion; absent in legacy history. */
  diff?: string
  /** True when the persisted diff was capped to keep session logs bounded. */
  diffTruncated?: boolean
  /** True when the file did not exist before this turn (revert = delete). */
  isNew?: boolean
  /** Absolute path of the pre-turn backup; null/undefined for new files. */
  backupPath?: string | null
  /** True once the user has reverted this change. */
  reverted?: boolean
}

export interface AgentChannel {
  provider: string
  baseUrl: string
  modelId: string
  apiKey: string
}

/** A file or directory whose content is injected into the turn prompt.
 *  Directories carry a rendered tree listing instead of file content. */
export interface ContextFile {
  path: string
  kind: 'file' | 'dir'
  content: string
  truncated: boolean
}

/** Context assembled by the main process and injected ahead of each run. */
export interface AgentContext {
  projectInstructions?: string
  memory?: MemoryItem[]
  skills?: SkillMeta[]
  /** Per-turn @-mentioned files (session-level context). */
  sessionFiles?: ContextFile[]
  /** Project-level persistent reference files, shown on every agent turn. */
  projectFiles?: ContextFile[]
}

export const AGENT_IPC = {
  SEND: 'agent:send',
  STOP: 'agent:stop',
  EVENT: 'agent:event',
  POLL: 'agent:poll',
  /** Outstanding approval / ask-user interactions (renderer reload recovery). */
  PENDING: 'agent:pending',
  /** Answer one interaction: approval decision or ask-user answers. */
  RESPOND: 'agent:respond',
} as const
