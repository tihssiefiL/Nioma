import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectSessionStore } from '../project-session-store'
import { SessionLog } from '../session-log'
import { searchSessions } from '../session-search'
import {
  selectSearchSessions,
  type SessionDescriptor,
  type SessionSearchOptions,
} from '../session-search-core'
import { UsageLedger } from '../usage-ledger'
import type { QueryOptions } from './messages'
import type { SearchIndexEngine } from './engine'

export const TEST_KEY = Buffer.alloc(32, 0x5a)
export const TEST_KEY_ID = 'test-key-1'

export interface TestHarness {
  dir: string
  sessionsDir: string
  ledgerPath: string
  ledgerMetaPath: string
  dbPath: string
  store: ProjectSessionStore
  log: SessionLog
  ledger: UsageLedger
  project: { id: string; name: string; root: string }
}

const tempDirs: string[] = []

export function cleanupHarnesses(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export function createHarness(): TestHarness {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-search-index-'))
  tempDirs.push(dir)
  const projectRoot = join(dir, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const store = new ProjectSessionStore(join(dir, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const sessionsDir = join(dir, 'sessions')
  const log = new SessionLog(sessionsDir)
  const ledgerPath = join(dir, 'usage-ledger.jsonl')
  const ledgerMetaPath = join(dir, 'usage-ledger.meta.json')
  const ledger = new UsageLedger({ ledgerPath, metaPath: ledgerMetaPath })
  const dbPath = join(dir, 'index', 'index.db')
  return {
    dir,
    sessionsDir,
    ledgerPath,
    ledgerMetaPath,
    dbPath,
    store,
    log,
    ledger,
    project: { id: project.id, name: project.name, root: project.root },
  }
}

export function descriptorsFor(
  harness: TestHarness,
  options: SessionSearchOptions = {},
): SessionDescriptor[] {
  return selectSearchSessions(harness.store.listAllSessions(), options).map((session) => ({
    id: session.id,
    title: session.title,
    projectId: session.projectId,
    mode: session.mode,
  }))
}

export function toQueryOptions(options: SessionSearchOptions = {}): QueryOptions {
  return {
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.perSessionLimit !== undefined ? { perSessionLimit: options.perSessionLimit } : {}),
  }
}

export function scan(
  harness: TestHarness,
  query: string,
  options: SessionSearchOptions = {},
): ReturnType<typeof searchSessions> {
  return searchSessions({ store: harness.store, log: harness.log }, query, options)
}

export function engineQuery(
  engine: SearchIndexEngine,
  harness: TestHarness,
  query: string,
  options: SessionSearchOptions = {},
) {
  return engine.query({
    query,
    options: toQueryOptions(options),
    sessions: descriptorsFor(harness, options),
  })
}

/** 循环处理完所有待重建批次（测试里同步驱动）。 */
export function drain(engine: SearchIndexEngine): void {
  let guard = 0
  while (engine.processPendingBatch()) {
    guard += 1
    if (guard > 10_000) throw new Error('pending batch drain did not settle')
  }
}

export function indexAll(engine: SearchIndexEngine, harness: TestHarness): void {
  engine.syncSessions(harness.store.listAllSessions().map((session) => session.id))
  drain(engine)
}
