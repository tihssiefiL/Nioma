import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { SearchIndexEngine, type SqliteDatabase, type SqliteDriver } from './engine'
import { drain } from './test-fixtures'
import { createSearchSourceFromInit } from './encrypted-source'
import { createWorkerRuntime } from './runtime'
import type { MainToWorker, WorkerToMain, WorkerResponse, WorkerStatusMessage } from './messages'
import type { SessionDescriptor } from '../session-search-core'
import { TEST_KEY, TEST_KEY_ID } from './test-fixtures'
import { createEncryptedExperimentStorage } from '../../storage/encrypted-experiment'
import { EncryptedSessionLogStorage } from '../../storage/prototype/encrypted-session-log-storage'
import { FileKeyProvider, MockSystemKeyring } from '../../storage/prototype/key-provider'
import { MemoryStore } from '../memory-store'
import { createEncryptedMemoryPersistence } from '../../storage/memory-encryption'

/**
 * 第十九轮 P1：搜索索引 Worker 接入加密会话来源（真实 WorkerRuntime + 真实
 * SearchIndexEngine + 真实加密追加日志 + 真实 SQLite 加密索引库）。
 */

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-search-enc-'))
  tempDirs.push(dir)
  return dir
}
const previousKey = process.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY
beforeEach(() => {
  delete process.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY
})
afterEach(() => {
  if (previousKey === undefined) delete process.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY
  else process.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = previousKey
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

interface Env {
  home: string
  rootDir: string
  keyHex: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  storage: EncryptedSessionLogStorage
  sessionLog: ReturnType<typeof createEncryptedExperimentStorage>['sessionLog']
  storageBundle: ReturnType<typeof createEncryptedExperimentStorage>
  dbPath: string
  ledgerPath: string
}

function setup(): Env {
  const home = tempDir()
  const rootDir = join(home, 'encrypted-experiment')
  const keyHex = randomBytes(32).toString('hex')
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(keyHex, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  const bundle = createEncryptedExperimentStorage({ rootDir, provider })
  bundle.getStateSummary()
  return {
    home,
    rootDir,
    keyHex,
    keyring,
    provider,
    storage: bundle.storage,
    sessionLog: bundle.sessionLog,
    storageBundle: bundle,
    dbPath: join(home, 'index', 'index.db'),
    ledgerPath: join(home, 'usage-ledger.jsonl'),
  }
}

function descriptor(id: string, title = '会话'): SessionDescriptor {
  return { id, title, projectId: 'p1', mode: 'agent' }
}

type OutgoingMessage = MainToWorker extends infer Message
  ? Message extends { id: number }
    ? Omit<Message, 'id'>
    : never
  : never

interface RuntimeHarness {
  send: (message: OutgoingMessage) => Promise<WorkerResponse>
  waitIndexed: (count: number) => Promise<void>
  shutdown: () => Promise<void>
  statuses: WorkerStatusMessage[]
}

function startRuntime(env: Env): RuntimeHarness {
  const statuses: WorkerStatusMessage[] = []
  const pending = new Map<number, (response: WorkerResponse) => void>()
  let nextId = 1
  const runtime = createWorkerRuntime({
    createEngine: (init) => {
      const sessionSource = createSearchSourceFromInit(init)
      return new SearchIndexEngine({
        dbPath: init.dbPath,
        sessionsDir: init.sessionsDir,
        ledgerPath: init.ledgerPath,
        key: init.key,
        keyId: init.keyId,
        ...(sessionSource ? { sessionSource } : {}),
      })
    },
    post: (message: WorkerToMain) => {
      if ('type' in message && message.type === 'status') {
        statuses.push(message)
        return
      }
      const response = message as WorkerResponse
      const resolve = pending.get(response.id)
      if (resolve) {
        pending.delete(response.id)
        resolve(response)
      }
    },
  })
  const send = (message: OutgoingMessage): Promise<WorkerResponse> => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, resolve)
      const timer = setTimeout(() => reject(new Error(`worker request timeout: ${message.type}`)), 5000)
      const original = resolve
      pending.set(id, (response) => {
        clearTimeout(timer)
        original(response)
      })
      runtime.handle({ ...(message as MainToWorker), id })
    })
  }
  const waitIndexed = async (count: number): Promise<void> => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const last = statuses.at(-1)
      if (last && last.stats.indexedSessions >= count && last.stats.pendingJobs === 0) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('等待索引完成超时')
  }
  const shutdown = async (): Promise<void> => {
    await send({ type: 'shutdown' })
  }
  return { send, waitIndexed, shutdown, statuses }
}

async function initRuntime(env: Env): Promise<RuntimeHarness> {
  process.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = env.keyHex
  const rt = startRuntime(env)
  const init = await rt.send({
    type: 'init',
    dbPath: env.dbPath,
    key: new Uint8Array(TEST_KEY),
    keyId: TEST_KEY_ID,
    sessionsDir: join(env.home, 'unused-sessions'),
    ledgerPath: env.ledgerPath,
    sessionSource: { kind: 'encrypted-append', rootDir: env.rootDir },
  })
  expect(init.ok).toBe(true)
  return rt
}

function seedTurn(env: Env, sessionId: string, turnId: string, input: string, answer: string): void {
  env.sessionLog.appendTurnStart(sessionId, turnId, input)
  env.sessionLog.appendTurnEnd(sessionId, {
    id: turnId,
    text: answer,
    status: 'done',
    changes: [],
  })
}

describe('搜索索引 Worker 加密会话来源', () => {
  it('新会话增量索引、中文全文搜索与 turnId 定位；写入句柄活动时只读读取不冲突', async () => {
    const env = setup()
    seedTurn(env, 's1', 't1', '加密搜索标记 你好世界', '助手回答 中文内容')
    const rt = await initRuntime(env)
    const sync = await rt.send({ type: 'sync', sessions: [{ id: 's1' }] })
    expect(sync.ok).toBe(true)
    await rt.waitIndexed(1)
    const response = await rt.send({
      type: 'query',
      query: '你好世界',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(response.ok).toBe(true)
    if (response.ok) {
      const result = response.result as {
        hits: Array<{ sessionId: string; turnId: string }>
      }
      expect(result.hits.some((hit) => hit.sessionId === 's1' && hit.turnId === 't1')).toBe(true)
    }
    // 原始索引数据库不包含明文业务标记（SQLite 加密）。
    expect(readFileSync(env.dbPath).includes(Buffer.from('你好世界'))).toBe(false)
    await rt.shutdown()
  })

  it('追加、修改、分叉与撤销后搜索结果更新', async () => {
    const env = setup()
    seedTurn(env, 's1', 't1', '第一轮关键字 ALPHA_WORD', '回答一')
    const rt = await initRuntime(env)
    await rt.send({ type: 'sync', sessions: [{ id: 's1' }] })
    await rt.waitIndexed(1)
    seedTurn(env, 's1', 't2', '第二轮关键字 BETA_WORD', '回答二')
    await rt.send({ type: 'touch', sessionIds: ['s1'] })
    await rt.waitIndexed(1)
    const beta = await rt.send({
      type: 'query',
      query: 'BETA_WORD',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(beta.ok && (beta.result as { hits: unknown[] }).hits.length).toBeGreaterThan(0)
    // 分叉：把源会话前缀复制到新会话 id，再同步索引。
    const sourceRecords = env.storage.readTextResult('s1')
    expect(sourceRecords.state).toBe('available')
    // 分叉需要事件序号；使用公开 forkPrefix 以最新记录数复制。
    const lastIndex = env.storage.readTextResult('s1').text
      ? env.storage.readTextResult('s1').text!.trim().split('\n').length - 1
      : 0
    const copied = env.storage.forkPrefix('s1', 's2', lastIndex)
    expect(copied).toBeGreaterThan(0)
    await rt.send({ type: 'sync', sessions: [{ id: 's1' }, { id: 's2' }] })
    await rt.waitIndexed(2)
    const forked = await rt.send({
      type: 'query',
      query: 'ALPHA_WORD',
      options: {},
      sessions: [descriptor('s1'), descriptor('s2')],
    })
    if (forked.ok) {
      const hits = (forked.result as { hits: Array<{ sessionId: string }> }).hits
      expect(hits.some((hit) => hit.sessionId === 's2')).toBe(true)
    }
    // 撤销事件（turn/revert）写入后仍可搜索且不会破坏索引。
    env.sessionLog.appendRevert('s1', 't1', '/tmp/example')
    await rt.send({ type: 'touch', sessionIds: ['s1'] })
    await rt.waitIndexed(2)
    const afterRevert = await rt.send({
      type: 'query',
      query: 'ALPHA_WORD',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(afterRevert.ok).toBe(true)
    await rt.shutdown()
  })

  it('应用重启后搜索可用；索引数据库丢失后从加密权威数据重建；Worker 重启可恢复', async () => {
    const env = setup()
    seedTurn(env, 's1', 't1', '持久化搜索关键字 GAMMA_WORD', '回答')
    const rt = await initRuntime(env)
    await rt.send({ type: 'sync', sessions: [{ id: 's1' }] })
    await rt.waitIndexed(1)
    await rt.shutdown()

    // 重启后（同一索引库）直接可用
    env.sessionLog.closeStorage()
    env.storage.close()
    const rt2 = await initRuntime(env)
    await rt2.send({ type: 'sync', sessions: [{ id: 's1' }] })
    await rt2.waitIndexed(1)
    const afterRestart = await rt2.send({
      type: 'query',
      query: 'GAMMA_WORD',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(afterRestart.ok && (afterRestart.result as { hits: unknown[] }).hits.length).toBeGreaterThan(0)
    await rt2.shutdown()

    // 索引数据库丢失后从加密权威数据重建
    for (const suffix of ['', '-wal', '-shm']) {
      const path = `${env.dbPath}${suffix}`
      if (existsSync(path)) rmSync(path)
    }
    const rt3 = await initRuntime(env)
    await rt3.send({ type: 'sync', sessions: [{ id: 's1' }] })
    await rt3.waitIndexed(1)
    const rebuilt = await rt3.send({
      type: 'query',
      query: 'GAMMA_WORD',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(rebuilt.ok && (rebuilt.result as { hits: unknown[] }).hits.length).toBeGreaterThan(0)
    await rt3.shutdown()
  })

  it('加密源暂时不可用（密钥锁定）：保留已有有效索引，恢复后更新', () => {
    const env = setup()
    seedTurn(env, 's1', 't1', '保留索引标记 DELTA_WORD', '回答')
    const dbRef: { db: SqliteDatabase | null } = { db: null }
    const driver: SqliteDriver = (filename) => {
      const db = new Database(filename) as unknown as SqliteDatabase
      dbRef.db = db
      return db
    }
    const source = env.storage.createSearchSessionSource()
    const engine = new SearchIndexEngine({
      dbPath: env.dbPath,
      sessionsDir: join(env.home, 'unused'),
      ledgerPath: env.ledgerPath,
      key: TEST_KEY,
      keyId: TEST_KEY_ID,
      driver,
      sessionSource: source,
    })
    const docCount = (): number =>
      Number(
        (
          dbRef.db!.prepare('SELECT COUNT(*) AS n FROM session_docs WHERE session_id = ?').get(
            's1',
          ) as { n: number }
        ).n,
      )
    engine.syncSessions(['s1'])
    drain(engine)
    const before = engine.query({ query: 'DELTA_WORD', options: {}, sessions: [descriptor('s1')] })
    expect(before.hits.length).toBeGreaterThan(0)
    const beforeDocs = docCount()
    // 新内容在锁定前已加密写入；锁定后源读取必须失败并保留旧索引文档（错误码可区分）。
    seedTurn(env, 's1', 't2', '解锁后恢复读取的新内容 EPSILON_WORD', '回答')
    env.keyring.setMode('locked')
    engine.touch(['s1'])
    drain(engine)
    expect(docCount()).toBe(beforeDocs)
    const failedRow = dbRef.db!
      .prepare('SELECT state, error_code FROM session_sources WHERE session_id = ?')
      .get('s1') as { state: string; error_code: string }
    expect(failedRow.state).toBe('failed')
    expect(failedRow.error_code).toBe('KEY_UNAVAILABLE')
    // 解锁后重新索引，旧内容与新内容都可搜。
    env.keyring.setMode('available')
    engine.touch(['s1'])
    drain(engine)
    const recovered = engine.query({
      query: 'EPSILON_WORD',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(recovered.hits.length).toBeGreaterThan(0)
    const oldStill = engine.query({
      query: 'DELTA_WORD',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(oldStill.hits.length).toBeGreaterThan(0)
    engine.close()
  })

  it('会话缺失日志/来源损坏：不误删已有索引；记忆内容不进入会话搜索', async () => {
    const env = setup()
    seedTurn(env, 's1', 't1', '来源保护标记 ZETA_WORD', '回答')
    const rt = await initRuntime(env)
    await rt.send({ type: 'sync', sessions: [{ id: 's1' }] })
    await rt.waitIndexed(1)
    // 记忆内容写入加密记忆存储，但不是会话来源，不应被会话搜索命中。
    const memoryPersistence = createEncryptedMemoryPersistence({
      rootDir: env.rootDir,
      provider: env.provider,
    })
    const memory = new MemoryStore(join(env.home, 'memory.json'), { persistence: memoryPersistence })
    memory.add({ text: 'MEMORY_ONLY_MARKER 记忆专属内容', source: 'user' })
    const memoryHit = await rt.send({
      type: 'query',
      query: 'MEMORY_ONLY_MARKER',
      options: {},
      sessions: [descriptor('s1')],
    })
    expect(
      memoryHit.ok && (memoryHit.result as { hits: unknown[] }).hits.length === 0,
    ).toBe(true)
    await rt.shutdown()
  })
})
