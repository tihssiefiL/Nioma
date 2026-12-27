import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectSessionStore } from '../../services/project-session-store'
import { SessionLog } from '../../services/session-log'
import { searchSessions } from '../../services/session-search'
import { SearchIndexEngine } from '../../services/search-index/engine'
import { drain, descriptorsFor } from '../../services/search-index/test-fixtures'
import { EncryptedStore } from './encrypted-store'
import { EncryptedSessionLogStorage } from './encrypted-session-log-storage'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'

/**
 * 第十二节：真实产品读取链路的小范围隔离接入验证。
 *
 * 同一组合成业务数据分别写入：
 * A. 现有明文存储（真实 ProjectSessionStore + SessionLog + 搜索索引引擎）
 * B. 加密存储适配原型（真实 SessionLog/ProjectSessionStore/SearchIndexEngine，
 *    分别通过最小可选接口接到追加式加密日志与加密元数据存储）
 * 比较业务层返回结果是否一致，不使用简化模拟实现替代产品模块。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-compat-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface World {
  dir: string
  sessionsDir: string
  store: ProjectSessionStore
  log: SessionLog
  provider?: FileKeyProvider
  storage?: EncryptedSessionLogStorage
  metaStore?: EncryptedStore
}

function createPlainWorld(): World {
  const dir = tempDir('nioma-plain-')
  const store = new ProjectSessionStore(join(dir, 'projects.json'))
  const sessionsDir = join(dir, 'sessions')
  const log = new SessionLog(sessionsDir)
  return { dir, sessionsDir, store, log }
}

function createEncryptedWorld(): World {
  const dir = tempDir('nioma-enc-')
  const keyring = new MockSystemKeyring('compat-acct', randomBytes(32))
  const provider = new FileKeyProvider({ dataDir: dir, keyring })
  provider.getOrCreateKey('storage', { create: true })
  const metaStore = new EncryptedStore({
    dir: join(dir, 'encrypted-meta'),
    provider,
    purpose: 'storage',
  })
  const store = new ProjectSessionStore(join(dir, 'projects.json'), {
    persistence: {
      read: () => metaStore.readFileOrNull('projects.json.enc')?.toString('utf8') ?? null,
      write: (text) => metaStore.writeFile('projects.json.enc', Buffer.from(text, 'utf8')),
    },
  })
  const storage = new EncryptedSessionLogStorage({
    rootDir: join(dir, 'encrypted-sessions'),
    provider,
    purpose: 'session-events',
  })
  const log = new SessionLog(join(dir, 'sessions'), storage)
  return { dir, sessionsDir: join(dir, 'encrypted-sessions'), store, log, provider, storage, metaStore }
}

function populateWorld(world: World, projectRoot: string): {
  projectId: string
  sessionId: string
  userId: string
} {
  // 固定时间，保证 A/B 两个世界的业务记录逐字段可比。
  const now = 1_700_000_000_000
  // 固定时间且不随调用次数漂移：明文/加密两条路径内部调用 Date.now 的次数不同，
  // 若使用递增 tick 会导致同一事件在两侧得到不同时间戳。
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const project = world.store.createProject({
    name: '合成项目',
    root: projectRoot,
  })
  const sessionId = 'sess-compat-1'
  world.store.createSession({
    projectId: project.id,
    id: sessionId,
    title: '合成兼容性会话',
    channelId: 'channel-x',
    modelId: 'model-x',
    mode: 'agent',
  })
  // 第二个会话用于验证会话列表与搜索多会话过滤。
  world.store.createSession({
    projectId: project.id,
    id: 'sess-compat-2',
    title: '第二个合成会话',
    channelId: 'channel-x',
    modelId: 'model-y',
    mode: 'agent',
  })

  const log = world.log
  // t1：用户消息、工具执行卡片、文件改动、Token/费用、推理旁路、审批交互。
  log.appendTurnStart(sessionId, 't1', '请分析项目并运行测试', [
    { id: 'att-1', name: 'note.md', mimeType: 'text/markdown', size: 12, kind: 'file', source: 'upload', createdAt: 1_700_000_000_000 },
  ])
  log.appendInteraction(sessionId, {
    id: 'int-1',
    turnId: 't1',
    kind: 'approval',
    verdict: 'approved',
    source: 'user',
    tool: 'bash',
    ruleId: 'rule-1',
    ruleTitle: '允许执行测试',
    waitedMs: 1200,
    at: 1_700_000_000_500,
  })
  log.appendTurnEnd(sessionId, {
    id: 't1',
    text: '已完成分析并运行测试，全部通过。',
    status: 'done',
    changes: [
      {
        path: join(projectRoot, 'a.ts'),
        added: 3,
        removed: 1,
        diff: '@@ -1 +1,3 @@\n-old\n+new',
      },
    ],
    steps: [
      {
        id: 'step-1',
        name: 'read',
        input: { path: 'a.ts' },
        status: 'ok',
        output: '读取 a.ts 完成',
        durationMs: 12,
      },
      {
        id: 'step-2',
        name: 'bash',
        input: { command: 'bun test' },
        status: 'ok',
        output: '12 passed',
        durationMs: 240,
      },
    ],
    usage: {
      input: 1200,
      output: 300,
      cacheRead: 400,
      cacheWrite: 50,
      total: 1950,
      cost: 0.0123,
      context: { tokens: 1950, contextWindow: 128_000, percent: 1.5 },
      billing: { source: 'reported', currency: 'CNY', amount: 0.09 },
    },
    startedAt: 1_700_000_000_100,
    durationMs: 900,
    thinking: '先读文件，再运行测试；结论：全部通过。',
    piLeafId: 'leaf-1',
    piLeafIdBefore: 'leaf-0',
    outcome: {
      toolFailureCount: 0,
      unresolvedFailures: 0,
      unresolvedTools: [],
      unresolvedDetails: [],
      verification: 'passed',
    },
  })
  // t2：被回退的中间轮次（含文件改动与未完成轮次）。
  log.appendTurnStart(sessionId, 't2', '试试另一种实现方案')
  log.appendTurnEnd(sessionId, {
    id: 't2',
    text: '已尝试方案 B',
    status: 'stopped',
    changes: [
      {
        path: join(projectRoot, 'b.ts'),
        added: 5,
        removed: 0,
        diff: '@@ -0,0 +1,5 @@\n+1\n+2\n+3\n+4\n+5',
      },
    ],
    steps: [
      {
        id: 'step-3',
        name: 'write',
        input: { path: 'b.ts' },
        status: 'error',
        output: '用户停止',
        durationMs: 50,
      },
    ],
    usage: {
      input: 500,
      output: 80,
      cacheRead: 100,
      cacheWrite: 0,
      total: 680,
      cost: 0.004,
    },
    startedAt: 1_700_000_001_100,
    durationMs: 500,
  })
  log.appendRevert(sessionId, 't1', join(world.dir, 'project', 'a.ts'))
  log.appendRecoveredChange(sessionId, 't1', {
    path: join(projectRoot, 'recovered.txt'),
    added: 1,
    removed: 0,
    diff: '@@ -0,0 +1 @@\n+recovered',
  })
  // 回退到 t1 之后新开 t3（新分支），并在 t3 中记录上下文使用与回答。
  log.appendBranch(sessionId, 't1', 't2')
  log.appendTurnStart(sessionId, 't3', '按方案 A 继续')
  log.appendTurnEnd(sessionId, {
    id: 't3',
    text: '已按方案 A 继续并完成。',
    status: 'done',
    changes: [],
    steps: [],
    usage: {
      input: 700,
      output: 150,
      cacheRead: 200,
      cacheWrite: 0,
      total: 1050,
      cost: 0.007,
      context: { tokens: 1050, contextWindow: 128_000, percent: 0.8 },
    },
    startedAt: 1_700_000_002_100,
    durationMs: 700,
  })
  // 第二个会话（用于多会话搜索与列表）。
  log.appendTurnStart('sess-compat-2', 'u1', '另一个会话里的搜索关键字 ALPHA_COMPAT')
  log.appendTurnEnd('sess-compat-2', {
    id: 'u1',
    text: '收到，另一个会话的答案也是 ALPHA_COMPAT。',
    status: 'done',
    changes: [],
    steps: [],
    usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, total: 70, cost: 0.001 },
    startedAt: 1_700_000_003_000,
    durationMs: 300,
  })
  const turns = log.readTurns(sessionId)
  return { projectId: project.id, sessionId, userId: turns[0]!.id }
}

function makeIndexEngine(world: World, name: string, encrypted: boolean): SearchIndexEngine {
  const indexDir = join(world.dir, `index-${name}`)
  mkdirSync(indexDir, { recursive: true })
  const ledgerPath = join(world.dir, `usage-ledger-${name}.jsonl`)
  writeFileSync(ledgerPath, '')
  return new SearchIndexEngine({
    dbPath: join(indexDir, 'index.db'),
    sessionsDir: world.sessionsDir,
    ledgerPath,
    key: Buffer.alloc(32, 0x3c),
    keyId: 'compat-key-1',
    ...(encrypted && world.storage
      ? { sessionSource: world.storage.createSearchSessionSource() }
      : {}),
  })
}

function normalizeSearchResult(result: ReturnType<typeof searchSessions>): unknown {
  return {
    hits: result.hits.map((hit) => ({
      sessionId: hit.sessionId,
      turnId: hit.turnId,
      turnNumber: hit.turnNumber,
      field: hit.field,
      snippet: hit.snippet,
      matchStart: hit.matchStart,
    })),
    scanned: result.scanned,
    skipped: result.skipped,
    truncated: result.truncated,
  }
}

describe('第十二节：真实产品链路兼容性（明文 A vs 加密适配 B）', () => {
  it('项目/会话列表、历史消息顺序、工具卡片、状态、费用、改动与重开读取一致', async () => {
    const plain = createPlainWorld()
    const encrypted = createEncryptedWorld()
    const sharedRoot = tempDir('nioma-shared-project-')
    const infoA = populateWorld(plain, sharedRoot)
    const infoB = populateWorld(encrypted, sharedRoot)
    expect(infoA.sessionId).toBe(infoB.sessionId)

    // 项目列表与会话列表（真实 ProjectSessionStore）；项目 UUID 各自生成，
    // 比较时归一化为稳定占位并校验会话与项目关联关系一致。
    const pickStore = (store: ProjectSessionStore, projectId: string) => ({
      projects: store.listProjects().map((p) => ({
        id: p.id === projectId ? 'PROJECT' : p.id,
        name: p.name,
        root: p.root,
        lastSessionId: p.lastSessionId,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
      sessions: store.listAllSessions().map((s) => ({
        id: s.id,
        projectId: s.projectId === projectId ? 'PROJECT' : s.projectId,
        mode: s.mode,
        title: s.title,
        channelId: s.channelId,
        modelId: s.modelId,
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })),
      byProject: store.listSessions(projectId).map((s) => s.id),
    })
    expect(pickStore(encrypted.store, infoB.projectId)).toEqual(
      pickStore(plain.store, infoA.projectId),
    )

    // 历史消息与当前分支折叠结果（真实 SessionLog + 同一解析/折叠函数）。
    const viewA = plain.log.readSession(infoA.sessionId)
    const viewB = encrypted.log.readSession(infoB.sessionId)
    expect(viewB).toEqual(viewA)
    expect(viewB.branched).toBe(true)
    expect(viewB.turns.map((t) => t.id)).toEqual(['t1', 't3'])
    expect(viewB.turns[0]!.steps.map((s) => ({ name: s.name, status: s.status }))).toEqual([
      { name: 'read', status: 'ok' },
      { name: 'bash', status: 'ok' },
    ])
    expect(viewB.turns[0]!.usage).toEqual(viewA.turns[0]!.usage)
    expect(viewB.turns[0]!.changes).toEqual(viewA.turns[0]!.changes)
    expect(viewB.turns[0]!.outcome).toEqual(viewA.turns[0]!.outcome)
    expect(viewB.turns[0]!.interactions).toEqual(viewA.turns[0]!.interactions)
    // 包含回退隐藏历史（历史定位/审计）。
    const allA = plain.log.readAllTurns(infoA.sessionId)
    const allB = encrypted.log.readAllTurns(infoB.sessionId)
    expect(allB).toEqual(allA)
    // 推理旁路（加密侧不落明文）。
    expect(encrypted.log.readThinking(infoB.sessionId, 't1')).toEqual(
      plain.log.readThinking(infoA.sessionId, 't1'),
    )
    // 异步读取路径与同步一致。
    expect(await encrypted.log.readTurnsAsync(infoB.sessionId)).toEqual(
      await plain.log.readTurnsAsync(infoA.sessionId),
    )
    // 按轮查询（历史定位）。
    expect(encrypted.log.getTurn(infoB.sessionId, 't1')).toEqual(
      plain.log.getTurn(infoA.sessionId, 't1'),
    )

    // 会话日志与元数据明文均未落到加密侧磁盘。
    const sessionFiles = readdirSync(join(encrypted.dir, 'encrypted-sessions', infoB.sessionId))
    expect(sessionFiles.some((name) => name.endsWith('events.jsonl'))).toBe(false)
    const rawEvents = readFileSync(
      join(encrypted.dir, 'encrypted-sessions', infoB.sessionId, 'events.append.enc'),
    ).toString('utf8')
    expect(rawEvents).not.toContain('请分析项目')
    expect(rawEvents).not.toContain('ALPHA_COMPAT')
    const rawMeta = readFileSync(join(encrypted.dir, 'encrypted-meta', 'projects.json.enc'), 'utf8')
    expect(rawMeta).not.toContain('合成项目')
    const rawThinking = readFileSync(
      join(encrypted.dir, 'encrypted-sessions', infoB.sessionId, 'thinking-enc', 't1.md.enc'),
      'utf8',
    )
    expect(rawThinking).not.toContain('先读文件')

    // 关闭后重新打开（新 SessionLog 适配实例 / 新 ProjectSessionStore 实例）。
    encrypted.storage!.close()
    const reopenedStore = new ProjectSessionStore(join(encrypted.dir, 'projects.json'), {
      persistence: {
        read: () =>
          encrypted.metaStore!.readFileOrNull('projects.json.enc')?.toString('utf8') ?? null,
        write: (text) =>
          encrypted.metaStore!.writeFile('projects.json.enc', Buffer.from(text, 'utf8')),
      },
    })
    const reopenedStorage = new EncryptedSessionLogStorage({
      rootDir: join(encrypted.dir, 'encrypted-sessions'),
      provider: encrypted.provider!,
      purpose: 'session-events',
    })
    const reopenedLog = new SessionLog(join(encrypted.dir, 'sessions'), reopenedStorage)
    expect(reopenedStore.listAllSessions().map((s) => s.id)).toEqual(
      plain.store.listAllSessions().map((s) => s.id),
    )
    expect(reopenedLog.readSession(infoB.sessionId)).toEqual(viewA)
    reopenedStorage.close()
  })

  it('搜索结果一致：真实扫描与真实 SQLite 索引引擎（明文 vs 加密来源）', async () => {
    const plain = createPlainWorld()
    const encrypted = createEncryptedWorld()
    const sharedRoot = tempDir('nioma-shared-project-')
    const infoA = populateWorld(plain, sharedRoot)
    const infoB = populateWorld(encrypted, sharedRoot)
    expect(infoB.sessionId).toBe(infoA.sessionId)

    // 1) 真实会话搜索（扫描日志路径）。
    const query = 'ALPHA_COMPAT'
    const scanA = searchSessions({ store: plain.store, log: plain.log }, query)
    const scanB = searchSessions({ store: encrypted.store, log: encrypted.log }, query)
    expect(normalizeSearchResult(scanB)).toEqual(normalizeSearchResult(scanA))
    expect(scanB.hits.length).toBeGreaterThan(0)
    const query2 = '分析项目'
    expect(
      normalizeSearchResult(
        searchSessions({ store: encrypted.store, log: encrypted.log }, query2),
      ),
    ).toEqual(normalizeSearchResult(searchSessions({ store: plain.store, log: plain.log }, query2)))

    // 2) 真实 SQLite 搜索索引引擎：A 走明文文件来源，B 走加密来源适配器。
    const engineA = makeIndexEngine(plain, 'a', false)
    const engineB = makeIndexEngine(encrypted, 'b', true)
    try {
      engineA.syncSessions(['sess-compat-1', 'sess-compat-2'])
      engineB.syncSessions(['sess-compat-1', 'sess-compat-2'])
      drain(engineA)
      drain(engineB)
      const opts = { limit: 20, perSessionLimit: 10 }
      const resultA = engineA.query({
        query,
        options: opts,
        sessions: descriptorsFor({ ...plain } as never, opts),
      })
      const sessionsB = descriptorsFor({ ...encrypted } as never, opts)
      const resultB = engineB.query({ query, options: opts, sessions: sessionsB })
      // 两个世界的 store 记录字段相同，描述符只取元数据（项目 UUID 归一化比较）。
      const normalizeDescriptors = (list: ReturnType<typeof descriptorsFor>) =>
        list.map((item) => ({ ...item, projectId: 'PROJECT' }))
      expect(normalizeDescriptors(sessionsB)).toEqual(
        normalizeDescriptors(descriptorsFor({ ...plain } as never, opts)),
      )
      expect(normalizeSearchResult(resultB)).toEqual(normalizeSearchResult(resultA))
      expect(resultB.hits.length).toBeGreaterThan(0)
      const result2A = engineA.query({
        query: '测试',
        options: opts,
        sessions: descriptorsFor({ ...plain } as never, opts),
      })
      const result2B = engineB.query({
        query: '测试',
        options: opts,
        sessions: sessionsB,
      })
      expect(normalizeSearchResult(result2B)).toEqual(normalizeSearchResult(result2A))
    } finally {
      engineA.close()
      engineB.close()
    }
  })

  it('分叉前缀语义与上下文压缩边界：前缀可重放为独立加密会话，未接入项明确记录', () => {
    const encrypted = createEncryptedWorld()
    const sharedRoot = tempDir('nioma-shared-project-')
    populateWorld(encrypted, sharedRoot)
    const sourceLog = encrypted.log
    const allEvents = encrypted.storage!.readText('sess-compat-1')!
      .split('\n')
      .filter((line) => line.trim() !== '')
    // 截止 t1 的 turn/end 事件（含 header）——等价于分叉保留到 t1。
    let cutIndex = -1
    for (let i = 0; i < allEvents.length; i += 1) {
      const event = JSON.parse(allEvents[i]!) as { type?: string; turnId?: string }
      if (event.type === 'turn/end' && event.turnId === 't1') {
        cutIndex = i
        break
      }
    }
    expect(cutIndex).toBeGreaterThan(0)
    const copied = encrypted.storage!.forkPrefix('sess-compat-1', 'sess-compat-fork', cutIndex)
    expect(copied).toBe(cutIndex + 1)
    const forkStorage = new EncryptedSessionLogStorage({
      rootDir: join(encrypted.dir, 'encrypted-sessions'),
      provider: encrypted.provider!,
      purpose: 'session-events',
    })
    const forkLog = new SessionLog(join(encrypted.dir, 'sessions'), encrypted.storage!)
    const forkTurns = forkLog.readTurns('sess-compat-fork')
    expect(forkTurns).toHaveLength(1)
    expect(forkTurns[0]!.id).toBe('t1')
    expect(forkTurns[0]!.text).toContain('已完成分析并运行测试')
    // 源会话不被分叉影响。
    expect(sourceLog.readTurns('sess-compat-1').map((t) => t.id)).toEqual(['t1', 't3'])
    encrypted.storage!.close()

    // 未接入边界（明确记录在兼容性报告）：Pi SDK transcript 压缩/分叉与附件
    // 目录复制仍走原有链路；本原型只覆盖 Nioma 自有会话日志与元数据。
    const capabilities = {
      sessionHistory: 'compatible',
      projectSessionMetadata: 'compatible',
      searchIndexRebuild: 'compatible',
      thinkingSidecar: 'compatible',
      forkPrefixReplay: 'compatible',
      piTranscriptCompaction: 'not-integrated',
      attachmentDirectoryFork: 'not-integrated',
    }
    expect(capabilities.piTranscriptCompaction).toBe('not-integrated')
  })
})
