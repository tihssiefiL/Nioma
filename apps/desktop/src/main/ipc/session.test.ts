import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SESSION_IPC, type SessionSearchResult } from '@nioma/protocol'
import { ProjectSessionStore } from '../services/project-session-store'
import { SessionLog } from '../services/session-log'
import { searchSessions, type SessionSearchIndex } from '../services/session-search'
import type { SessionSearchOptions } from '../services/session-search-core'
import type { ForkRuntime } from '../services/session-fork'
import { createMemoryIpcRouter, type MemoryIpcRouter } from '../core/ipc-router'
import { registerSessionIpc } from './session'

let tempDir: string | null = null
let activeRouter: MemoryIpcRouter | null = null

afterEach(() => {
  vi.unstubAllEnvs()
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
  activeRouter = null
})

interface Fixture {
  store: ProjectSessionStore
  log: SessionLog
  sessionId: string
  projectId: string
}

function register(options: { runtime?: ForkRuntime; searchIndex?: SessionSearchIndex } = {}): Fixture {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-ipc-session-'))
  vi.stubEnv('NIOMA_HOME', tempDir)
  const projectRoot = join(tempDir, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const store = new ProjectSessionStore(join(tempDir, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const log = new SessionLog(join(tempDir, 'sessions'))
  const session = store.createSession({
    projectId: project.id,
    title: '会话标题',
    channelId: 'ch-1',
    modelId: 'm-1',
  })
  log.appendTurnStart(session.id, 't1', '搜索关键词在这里')
  log.appendTurnEnd(session.id, { id: 't1', text: '回答', status: 'done', changes: [] })

  activeRouter = createMemoryIpcRouter()
  registerSessionIpc(
    log,
    store,
    { list: () => [] } as never,
    activeRouter,
    { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
    { openPath: async () => '' },
    '/documents',
    undefined, // todos
    undefined, // interactions
    undefined, // attachments
    undefined, // mcpStore
    undefined, // tasks
    options.runtime,
    undefined, // isRunning
    { close: async () => ({ closed: false }) }, // pages
    undefined, // analysisBusy
    undefined, // sessionDirGrants
    undefined, // memoryStore
    undefined, // onSessionToolsChanged
    undefined, // hasQueued
    options.searchIndex,
  )
  return { store, log, sessionId: session.id, projectId: project.id }
}

function handler<T extends (...args: never[]) => unknown>(channel: string): T {
  if (!activeRouter) throw new Error('router not initialized')
  return ((...args: unknown[]) => activeRouter!.invoke(channel, ...args.slice(1))) as unknown as T
}

describe('SESSION_IPC.SEARCH', () => {
  it('uses the index when it returns a result and falls back to scanning on null/error', async () => {
    const calls: Array<{ query: string; options: SessionSearchOptions; sessions: unknown }> = []
    const indexedResult: SessionSearchResult = {
      hits: [],
      scanned: 7,
      skipped: 0,
      truncated: true,
    }
    let next: () => Promise<SessionSearchResult | null> = async () => indexedResult
    const searchIndex: SessionSearchIndex = {
      search: async (input) => {
        calls.push(input)
        return next()
      },
    }
    const h = register({ searchIndex })
    const search = handler<(event: unknown, input: unknown) => Promise<SessionSearchResult>>(
      SESSION_IPC.SEARCH,
    )

    const indexed = await search(null, {
      query: 'x'.repeat(300),
      limit: 9999,
      perSessionLimit: 0,
      mode: 'agent',
      projectId: h.projectId,
    })
    expect(indexed).toEqual(indexedResult)
    expect(calls[0]).toMatchObject({
      query: 'x'.repeat(200),
      options: { limit: 500, perSessionLimit: 1, mode: 'agent', projectId: h.projectId },
    })
    expect(calls[0]?.sessions).toEqual([
      { id: h.sessionId, title: '会话标题', projectId: h.projectId, mode: 'agent' },
    ])

    const expected = searchSessions({ store: h.store, log: h.log }, '搜索关键词')
    next = async () => null
    expect(await search(null, { query: '搜索关键词' })).toEqual(expected)
    next = async () => {
      throw new Error('index failed')
    }
    expect(await search(null, { query: '搜索关键词' })).toEqual(expected)
  })
})

describe('SESSION_IPC.FORK / REMOVE 索引钩子', () => {
  it('touches the index with the forked session id', async () => {
    const touched: string[] = []
    const searchIndex: SessionSearchIndex = {
      search: async () => null,
      touch: (sessionId) => touched.push(sessionId),
    }
    const runtime: ForkRuntime = {
      getState: async () => ({ status: 'idle' }),
      forkSession: async () => ({ file: 'transcript.jsonl' }),
    }
    const h = register({ runtime, searchIndex })
    const fork = handler<(event: unknown, input: unknown) => Promise<{ id: string }>>(
      SESSION_IPC.FORK,
    )

    const forked = await fork(null, { sessionId: h.sessionId })
    expect(forked.id).not.toBe(h.sessionId)
    expect(touched).toEqual([forked.id])
  })

  it('removes the deleted session ids from the index', () => {
    const removed: string[][] = []
    const searchIndex: SessionSearchIndex = {
      search: async () => null,
      remove: (sessionIds) => removed.push([...sessionIds]),
    }
    const h = register({ searchIndex })
    const remove = handler<(event: unknown, id: unknown) => { removed: string[] }>(
      SESSION_IPC.REMOVE,
    )

    const result = remove(null, h.sessionId)
    expect(result.removed).toEqual([h.sessionId])
    expect(removed).toEqual([[h.sessionId]])
  })
})
