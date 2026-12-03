import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectSessionStore } from './project-session-store'

let tempDir: string | null = null

function createStore(): ProjectSessionStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-store-'))
  return new ProjectSessionStore(join(tempDir, 'projects.json'))
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('ProjectSessionStore', () => {
  it('creates a project and reuses it for the same root', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))

    const project = store.createProject({ name: 'Demo', root })
    expect(store.listProjects()).toHaveLength(1)

    const again = store.createProject({ name: 'Other', root })
    expect(again.id).toBe(project.id)
    expect(store.listProjects()).toHaveLength(1)

    rmSync(root, { recursive: true, force: true })
  })

  it('creates sessions under a project and keeps the last session pointer', () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
    const project = store.createProject({ name: 'Demo', root })

    const session = store.createSession({
      projectId: project.id,
      title: '任务一',
      channelId: 'ch-1',
      modelId: 'deepseek-chat',
    })

    expect(store.listSessions(project.id)).toHaveLength(1)
    expect(store.getProject(project.id)?.lastSessionId).toBe(session.id)

    rmSync(root, { recursive: true, force: true })
  })

  it('removes a project but never touches the project directory', async () => {
    const store = createStore()
    const root = mkdtempSync(join(tmpdir(), 'nioma-proj-'))
    const project = store.createProject({ name: 'Demo', root })
    store.createSession({
      projectId: project.id,
      title: '任务一',
      channelId: 'ch-1',
      modelId: 'deepseek-chat',
    })

    store.removeProject(project.id)

    expect(store.listProjects()).toHaveLength(0)
    expect(store.listSessions(project.id)).toHaveLength(0)
    // Directory still exists on disk.
    const fs = await import('node:fs')
    expect(fs.existsSync(root)).toBe(true)

    rmSync(root, { recursive: true, force: true })
  })
})
