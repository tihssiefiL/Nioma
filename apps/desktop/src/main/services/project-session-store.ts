import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'
import { toReal, type WorkspaceGrant } from './workspace'
import type { SessionMode } from '@nioma/protocol'

export interface ProjectRecord {
  id: string
  name: string
  root: string
  createdAt: number
  updatedAt: number
  lastSessionId?: string
}

export interface SessionRecord {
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

interface StoreShape {
  version: 1
  projects: ProjectRecord[]
  sessions: SessionRecord[]
}

export class ProjectSessionStore {
  private data: StoreShape
  private readonly storePath: string

  constructor(storePath: string = join(getConfigDir(), 'projects.json')) {
    this.storePath = storePath
    this.data = this.load()
  }

  listProjects(): ProjectRecord[] {
    return [...this.data.projects]
  }

  listSessions(projectId: string): SessionRecord[] {
    return this.data.sessions.filter((session) => session.projectId === projectId)
  }

  /** All sessions across projects, most recently updated first. */
  listAllSessions(): SessionRecord[] {
    // Reverse first so equal timestamps (same-ms creation) keep newest-first.
    return [...this.data.sessions].reverse().sort((a, b) => b.updatedAt - a.updatedAt)
  }

  getProject(id: string): ProjectRecord | undefined {
    return this.data.projects.find((project) => project.id === id)
  }

  getSession(id: string): SessionRecord | undefined {
    return this.data.sessions.find((session) => session.id === id)
  }

  createProject(input: { name: string; root: string }): ProjectRecord {
    const name = input.name.trim() || input.root.split('/').pop() || '未命名项目'
    if (!existsSync(input.root)) throw new Error('项目目录不存在')

    const existing = this.data.projects.find((project) => project.root === input.root)
    if (existing) return existing

    const now = Date.now()
    const record: ProjectRecord = {
      id: randomUUID(),
      name,
      root: input.root,
      createdAt: now,
      updatedAt: now,
    }

    this.data = { ...this.data, projects: [...this.data.projects, record] }
    this.flush()
    return record
  }

  createSession(input: {
    projectId: string
    title: string
    channelId: string
    modelId: string
    mode?: SessionMode
    /** Fixed id for migrating the legacy 'default' session. */
    id?: string
  }): SessionRecord {
    const project = this.getProject(input.projectId)
    if (input.projectId && !project) throw new Error('项目不存在')
    if (input.id && this.getSession(input.id)) return this.getSession(input.id) as SessionRecord

    const now = Date.now()
    const record: SessionRecord = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      mode: input.mode ?? 'agent',
      title: input.title.trim() || '新会话',
      channelId: input.channelId,
      modelId: input.modelId,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    }

    this.data = {
      ...this.data,
      sessions: [...this.data.sessions, record],
      projects: this.data.projects.map((project) =>
        project.id === input.projectId
          ? { ...project, lastSessionId: record.id, updatedAt: now }
          : project,
      ),
    }

    this.flush()
    return record
  }

  removeProject(id: string): void {
    const project = this.getProject(id)
    if (!project) return

    // Remove index only; the project directory itself is never touched.
    this.data = {
      ...this.data,
      projects: this.data.projects.filter((item) => item.id !== id),
      sessions: this.data.sessions.filter((session) => session.projectId !== id),
    }
    this.flush()
  }

  removeSession(id: string): void {
    this.data = { ...this.data, sessions: this.data.sessions.filter((s) => s.id !== id) }
    this.flush()
  }

  updateSession(id: string, patch: Partial<Pick<SessionRecord, 'title' | 'status'>>): SessionRecord {
    const session = this.getSession(id)
    if (!session) throw new Error('会话不存在')

    const next: SessionRecord = { ...session, ...patch, updatedAt: Date.now() }
    this.data = {
      ...this.data,
      sessions: this.data.sessions.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  load(): StoreShape {
    if (!existsSync(this.storePath)) return { version: 1, projects: [], sessions: [] }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) {
        return { version: 1, projects: [], sessions: [] }
      }

      const record = parsed as Partial<StoreShape>
      return {
        version: 1,
        projects: Array.isArray(record.projects) ? record.projects : [],
        // Sessions written before mode switching existed default to agent.
        sessions: (Array.isArray(record.sessions) ? record.sessions : []).map((session) => ({
          ...session,
          mode: session.mode === 'chat' ? 'chat' : 'agent',
        })),
      }
    } catch {
      return { version: 1, projects: [], sessions: [] }
    }
  }

  private flush(): void {
    writeJsonFileAtomic(this.storePath, this.data)
  }
}

export function projectGrants(project: ProjectRecord): WorkspaceGrant[] {
  return [
    {
      root: toReal(project.root),
      mode: 'write',
      source: 'project',
      grantedAt: project.createdAt,
    },
  ]
}

/** Auto-title a fresh session from its first user input. */
export function deriveSessionTitle(currentTitle: string, input: string): string | null {
  if (currentTitle !== '新会话' && currentTitle !== '默认会话') return null
  const trimmed = input.trim().replace(/\s+/g, ' ')
  if (!trimmed) return null
  return trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed
}
