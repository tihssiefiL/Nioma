import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@nioma/protocol'
import {
  TEST_KEY,
  TEST_KEY_ID,
  cleanupHarnesses,
  createHarness,
  descriptorsFor,
  drain,
  engineQuery,
  indexAll,
  scan,
  type TestHarness,
} from './test-fixtures'
import {
  SearchIndexEngine,
  SearchIndexEngineError,
  statEquals,
  type SearchIndexEngineOptions,
  type SqliteDatabase,
  type SqliteDriver,
  type SqliteStatement,
} from './engine'
import type { SessionSearchOptions } from '../session-search-core'

const CANARY = 'CANARY_SECRET_MARKER_7f3a4b'

afterEach(() => {
  cleanupHarnesses()
})

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function makeEngine(
  h: TestHarness,
  options: Partial<SearchIndexEngineOptions> = {},
): SearchIndexEngine {
  return new SearchIndexEngine({
    dbPath: h.dbPath,
    sessionsDir: h.sessionsDir,
    ledgerPath: h.ledgerPath,
    key: TEST_KEY,
    keyId: TEST_KEY_ID,
    ...options,
  })
}

interface RichFixture {
  s1: string
  s2: string
  s3: string
  s4: string
  s5: string
  s6: string
  s7: string
  s8: string
}

/**
 * 覆盖检索语义的样例：多轮、多步工具输出、4000 字符边界、思维链/diff/附件
 * 排除项、中断轮次、分支回退、未来格式、损坏行、缺失日志、单会话超上限、
 * 空白折叠片段。
 */
function buildRichFixture(h: TestHarness): RichFixture {
  const create = (title: string, mode?: 'agent' | 'chat'): string =>
    h.store.createSession({
      projectId: h.project.id,
      title,
      channelId: 'ch-1',
      modelId: 'm-1',
      ...(mode ? { mode } : {}),
    }).id

  const s1 = create('启动与缓存')
  h.log.appendTurnStart(
    s1,
    't1',
    `为什么 启动 这么慢？/Users/nioma/projects/alpha/src/index.ts ${CANARY}`,
  )
  h.log.appendTurnEnd(s1, { id: 't1', text: '先看 Vite 配置 Startup Timeout', status: 'done', changes: [] })
  h.log.appendTurnStart(s1, 't2', '跑一下测试')
  h.log.appendTurnEnd(s1, {
    id: 't2',
    text: '全部通过',
    status: 'done',
    changes: [],
    steps: [
      {
        id: 'step-1',
        name: 'bash',
        input: {},
        status: 'ok',
        output: 'FAIL src/launch.test.ts > startup timeout in searchSessions(',
      },
      { id: 'step-2', name: 'bash', input: {}, status: 'ok', output: '第二条工具输出 mention 缓存 与 a=>b' },
    ],
  })
  h.log.appendTurnStart(s1, 't3', '搜索算法')
  h.log.appendTurnEnd(s1, {
    id: 't3',
    text: '搜索算法要说明的文本',
    status: 'done',
    changes: [],
    steps: [
      {
        id: 'step-edge',
        name: 'bash',
        input: {},
        status: 'ok',
        output: `${'A'.repeat(3990)}EDGE4000BBOUTSIDE_TOKEN`,
      },
    ],
  })
  h.log.appendTurnStart(
    s1,
    't4',
    '带附件的问题',
    [
      {
        id: 'att-1',
        name: 'ATTACHMENT_ONLY_TOKEN.txt',
        mimeType: 'text/plain',
        size: 10,
        kind: 'file',
        source: 'upload',
        createdAt: 1,
      },
    ],
    [],
    { quotes: [{ text: 'QUOTE_ONLY_TOKEN', role: 'user', turnNumber: 1 }] },
  )
  h.log.appendTurnEnd(s1, {
    id: 't4',
    text: '带交付与 diff 的回答',
    status: 'done',
    changes: [{ path: '/p/DIFF_ONLY_TOKEN.txt', added: 1, removed: 0, diff: '+DIFF_ONLY_TOKEN' }],
    deliverables: [{ path: 'DELIVERABLE_ONLY_TOKEN.md', note: 'note' }],
    thinking: 'THINKING_ONLY_TOKEN 思考',
  })
  h.log.appendTurnStart(s1, 't5', '中断的问题 INTERRUPTED_TOKEN')

  const s2 = create('闲聊', 'chat')
  h.log.appendTurnStart(s2, 'c1', '数据库迁移与加密密钥')
  h.log.appendTurnEnd(s2, {
    id: 'c1',
    text: '缓存 与 数据库 迁移说明 "hello" (world)',
    status: 'done',
    changes: [],
  })
  h.log.appendTurnStart(s2, 'c2', 'a=>b 和 🚀部署')
  h.log.appendTurnEnd(s2, {
    id: 'c2',
    text: 'C:\\Users\\nioma\\AppData\\Roaming 路径 /Users/nioma/projects/alpha/src/index.ts',
    status: 'done',
    changes: [],
  })

  const s3 = create('分支会话')
  h.log.appendTurnStart(s3, 'b1', '旧分支词 保留轮次')
  h.log.appendTurnEnd(s3, { id: 'b1', text: '保留回答', status: 'done', changes: [] })
  h.log.appendTurnStart(s3, 'b2', '旧分支词 被回退的轮次 REVERTED_ONLY_TOKEN')
  h.log.appendTurnEnd(s3, { id: 'b2', text: '回退回答', status: 'done', changes: [] })
  h.log.appendBranch(s3, 'b1', 'b2')
  h.log.appendTurnStart(s3, 'b3', '新分支词 after rewind')
  h.log.appendTurnEnd(s3, { id: 'b3', text: '新回答', status: 'done', changes: [] })

  const s4 = create('未来格式')
  mkdirSync(join(h.sessionsDir, s4), { recursive: true })
  writeFileSync(
    join(h.sessionsDir, s4, 'events.jsonl'),
    `${JSON.stringify({ type: 'session/header', formatVersion: SESSION_FORMAT_VERSION + 1, createdAt: 1 })}\n`,
    'utf8',
  )

  const s5 = create('损坏行')
  h.log.appendTurnStart(s5, 'd1', '损坏行的有效轮次 关键词')
  h.log.appendTurnEnd(s5, { id: 'd1', text: 'ok', status: 'done', changes: [] })
  appendFileSync(join(h.sessionsDir, s5, 'events.jsonl'), 'not-json\n{"no":"type"}\n', 'utf8')

  const s6 = create('缺失日志')

  const s7 = create('多轮命中')
  for (let index = 0; index < 8; index += 1) {
    h.log.appendTurnStart(s7, `m${index}`, `第 ${index} 轮 相同关键词`)
    h.log.appendTurnEnd(s7, { id: `m${index}`, text: 'ok', status: 'done', changes: [] })
  }

  const s8 = create('空白片段')
  h.log.appendTurnStart(s8, 'w1', '第一行\n\n第二行   里有   空白\n\t折叠 关键词 还有后文')
  h.log.appendTurnEnd(s8, {
    id: 'w1',
    text: `空白 前缀 ${'x'.repeat(120)}关键词${'y'.repeat(120)} 后缀`,
    status: 'done',
    changes: [],
  })

  return { s1, s2, s3, s4, s5, s6, s7, s8 }
}

const QUERIES = [
  '启动',
  '缓存',
  '加密',
  '数据库',
  '数据库迁移',
  'SQL',
  'startup',
  'Startup Timeout',
  'STARTUP TIMEOUT',
  '/Users/nioma/projects/alpha/src/index.ts',
  'C:\\Users\\nioma\\AppData\\Roaming',
  'searchSessions(',
  'a=>b',
  '"hello" (world)',
  '🚀部署',
  'EDGE4000',
  'OUTSIDE_TOKEN',
  'THINKING_ONLY_TOKEN',
  'DIFF_ONLY_TOKEN',
  'ATTACHMENT_ONLY_TOKEN',
  'DELIVERABLE_ONLY_TOKEN',
  'QUOTE_ONLY_TOKEN',
  '旧分支词',
  'REVERTED_ONLY_TOKEN',
  '新分支词',
  '相同关键词',
  '关键词',
  'INTERRUPTED_TOKEN',
  '不存在词',
  '  数据库  ',
  '空白\n\t折叠',
  '   ',
]

const OPTION_SETS: SessionSearchOptions[] = [
  {},
  { limit: 3 },
  { limit: 4, perSessionLimit: 1 },
  { limit: 2, perSessionLimit: 10 },
  { limit: 500, perSessionLimit: 4 },
  { mode: 'chat' },
  { projectId: 'no-such-project' },
]

describe('SearchIndexEngine · 打开、探测与加密', () => {
  it('opens an encrypted SQLCipher-compatible database with required pragmas', () => {
    const h = createHarness()
    const engine = makeEngine(h)
    const info = engine.describe()
    expect(info.cipher.toLowerCase()).toContain('sqlcipher')
    expect(info.tempStore).toBe(2)
    expect(info.journalMode).toBe('wal')
    expect(info.userVersion).toBe(2)
    expect(info.ftsTokenizer).toBe('trigram')
    expect(info.keyId).toBe(TEST_KEY_ID)
    expect(info.wasCleanShutdown).toBe(false)
    expect(info.sqlite3mcVersion.length).toBeGreaterThan(0)
    engine.shutdown()
  })

  it('keeps content encrypted at rest and unreadable by plain SQLite or a wrong key', () => {
    const h = createHarness()
    const session = h.store.createSession({
      projectId: h.project.id,
      title: '加密验证',
      channelId: 'ch-1',
      modelId: 'm-1',
    }).id
    h.log.appendTurnStart(session, 't1', `含敏感标记 ${CANARY} 的内容`)
    h.log.appendTurnEnd(session, { id: 't1', text: 'ok', status: 'done', changes: [] })

    const engine = makeEngine(h)
    indexAll(engine, h)
    expect(engineQuery(engine, h, CANARY).hits).toHaveLength(1)
    engine.shutdown()

    // 索引目录下所有文件（db / wal / shm）不得出现明文标记。
    const indexDir = dirname(h.dbPath)
    const files = readdirSync(indexDir, { recursive: true }) as string[]
    expect(files.length).toBeGreaterThan(0)
    for (const name of files) {
      const path = join(indexDir, name)
      if (statSync(path).isFile()) {
        expect(readFileSync(path).includes(Buffer.from(CANARY))).toBe(false)
      }
    }
    // 文件头不是明文 SQLite 头。
    expect(readFileSync(h.dbPath).subarray(0, 15).toString('utf8')).not.toBe('SQLite format 3')

    // 普通 SQLite（node:sqlite）读不了。
    expect(() => {
      const plain = new DatabaseSync(h.dbPath)
      try {
        plain.prepare('SELECT count(*) AS n FROM sqlite_master').get()
      } finally {
        plain.close()
      }
    }).toThrow()

    // 错误密钥：报 KEY_OR_CORRUPT 且保留原文件原样。
    const before = readFileSync(h.dbPath)
    const wrongKey = Buffer.alloc(32, 0x11)
    let wrongError: unknown
    try {
      makeEngine(h, { key: wrongKey })
    } catch (error) {
      wrongError = error
    }
    expect(wrongError).toBeInstanceOf(SearchIndexEngineError)
    expect((wrongError as SearchIndexEngineError).code).toBe('KEY_OR_CORRUPT')
    expect(readFileSync(h.dbPath).equals(before)).toBe(true)

    // 同一密钥但 keyId 不一致：KEY_MISMATCH，同样不覆盖。
    let mismatchError: unknown
    try {
      makeEngine(h, { keyId: 'some-other-key-id' })
    } catch (error) {
      mismatchError = error
    }
    expect(mismatchError).toBeInstanceOf(SearchIndexEngineError)
    expect((mismatchError as SearchIndexEngineError).code).toBe('KEY_MISMATCH')
    expect(readFileSync(h.dbPath).equals(before)).toBe(true)
  })

  it('reports DRIVER_UNAVAILABLE without creating any database file', () => {
    const h = createHarness()
    const failing: SqliteDriver = () => {
      throw new Error('native binding missing')
    }
    let error: unknown
    try {
      makeEngine(h, { driver: failing })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(SearchIndexEngineError)
    expect((error as SearchIndexEngineError).code).toBe('DRIVER_UNAVAILABLE')
    expect(existsSync(h.dbPath)).toBe(false)

    // 驱动可用但 FTS5/trigram 不可用：同样不创建磁盘文件。
    const noFts: SqliteDriver = (filename) => {
      const real = new Database(filename) as unknown as SqliteDatabase
      return {
        pragma: (source, options) => real.pragma(source, options),
        prepare: (source) => real.prepare(source),
        close: () => real.close(),
        exec: (source) => {
          if (source.toLowerCase().includes('fts5')) throw new Error('no such module: fts5')
          real.exec(source)
        },
      }
    }
    let ftsError: unknown
    try {
      makeEngine(h, { driver: noFts })
    } catch (caught) {
      ftsError = caught
    }
    expect(ftsError).toBeInstanceOf(SearchIndexEngineError)
    expect((ftsError as SearchIndexEngineError).code).toBe('DRIVER_UNAVAILABLE')
    expect(existsSync(h.dbPath)).toBe(false)
  })

  it('keeps the same directory untouched when no index exists yet', () => {
    const h = createHarness()
    expect(statEquals(null, null)).toBe(true)
    expect(statEquals({ size: 1, mtimeMs: 1, ctimeMs: 1, ino: '1', dev: '1' }, null)).toBe(false)
  })
})

describe('SearchIndexEngine · 检索差分（与 searchSessions 逐字段一致）', () => {
  it('matches searchSessions before indexing (all stale → source scan)', () => {
    const h = createHarness()
    buildRichFixture(h)
    const engine = makeEngine(h)
    for (const query of ['启动', '数据库', '相同关键词', '不存在词']) {
      expect(engineQuery(engine, h, query)).toEqual(scan(h, query))
    }
    engine.close()
  })

  it('matches searchSessions on every query/option set after indexing', () => {
    const h = createHarness()
    buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    for (const options of OPTION_SETS) {
      for (const query of QUERIES) {
        const expected = scan(h, query, options)
        const actual = engineQuery(engine, h, query, options)
        expect(actual, `query=${JSON.stringify(query)} options=${JSON.stringify(options)}`).toEqual(
          expected,
        )
      }
    }
    engine.close()
  })

  it('keeps the same result order as scan when updatedAt ties', () => {
    const h = createHarness()
    const frozenNow = Date.now()
    const spy = vi.spyOn(Date, 'now').mockReturnValue(frozenNow)
    try {
      const first = h.store.createSession({
        projectId: h.project.id,
        title: '同时间 A',
        channelId: 'ch-1',
        modelId: 'm-1',
      }).id
      const second = h.store.createSession({
        projectId: h.project.id,
        title: '同时间 B',
        channelId: 'ch-1',
        modelId: 'm-1',
      }).id
      for (const [id, token] of [
        [first, 'SAME_TIME_TOKEN 来自 A'],
        [second, 'SAME_TIME_TOKEN 来自 B'],
      ] as const) {
        h.log.appendTurnStart(id, `t-${id}`, token)
        h.log.appendTurnEnd(id, { id: `t-${id}`, text: 'ok', status: 'done', changes: [] })
      }
      const engine = makeEngine(h)
      indexAll(engine, h)
      const expected = scan(h, 'SAME_TIME_TOKEN')
      const actual = engineQuery(engine, h, 'SAME_TIME_TOKEN')
      expect(actual).toEqual(expected)
      expect(actual.hits.map((hit) => hit.sessionId)).toEqual(
        expected.hits.map((hit) => hit.sessionId),
      )
      expect(actual.hits.map((hit) => hit.sessionId)).toEqual([second, first])
      engine.close()
    } finally {
      spy.mockRestore()
    }
  })

  it('reports accurate stats and preserves failed/missing states', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    const stats = engine.stats()
    expect(stats.indexedSessions).toBe(6)
    expect(stats.staleSessions).toBe(0)
    expect(stats.pendingJobs).toBe(0)
    expect(typeof stats.lastIndexedAt).toBe('number')
    expect(engine.sourceRecord(fixture.s4)).toMatchObject({
      state: 'failed',
      errorCode: 'SESSION_FORMAT_UNSUPPORTED',
    })
    expect(engine.sourceRecord(fixture.s6)?.state).toBe('missing')
    expect(engine.sourceRecord(fixture.s5)?.damagedLines).toBe(2)
    expect(engine.sourceRecord(fixture.s1)?.turnCount).toBe(5)
    expect(engine.sourceRecord(fixture.s3)?.turnCount).toBe(2) // b1 + b3
    engine.close()
  })

  it('uses the FTS path for ≥3 code points and falls back to source scan for short queries', () => {
    const h = createHarness()
    buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    engine.counters.ftsQueries = 0
    engine.counters.sourceScans = 0
    engine.counters.skipped = 0
    const long = engineQuery(engine, h, '数据库')
    expect(long).toEqual(scan(h, '数据库'))
    expect(engine.counters.ftsQueries).toBeGreaterThan(0)
    expect(engine.counters.sourceScans).toBe(0)
    expect(engine.counters.skipped).toBe(1) // 未来格式会话 fresh failed → skipped

    engine.counters.ftsQueries = 0
    engine.counters.sourceScans = 0
    engine.counters.skipped = 0
    const short = engineQuery(engine, h, '缓存')
    expect(short).toEqual(scan(h, '缓存'))
    expect(engine.counters.ftsQueries).toBe(0)
    expect(engine.counters.sourceScans).toBeGreaterThan(0)

    const empty = engineQuery(engine, h, '   ')
    expect(empty).toEqual({ hits: [], scanned: 0, skipped: 0, truncated: false })
    engine.close()
  })

  it('caps per-session hits and detects truncation identically', () => {
    const h = createHarness()
    buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)
    const capped = engineQuery(engine, h, '相同关键词')
    expect(capped).toEqual(scan(h, '相同关键词'))
    expect(capped.hits).toHaveLength(5)
    expect(capped.truncated).toBe(true)
    const more = engineQuery(engine, h, '相同关键词', { perSessionLimit: 10 })
    expect(more).toEqual(scan(h, '相同关键词', { perSessionLimit: 10 }))
    expect(more.hits).toHaveLength(8)
    expect(more.truncated).toBe(false)
    engine.close()
  })
})

describe('SearchIndexEngine · 失效与一致性', () => {
  it('serves stale sessions from source and switches back to FTS after touch + rebuild', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)
    const before = engine.sourceRecord(fixture.s1)

    // 文件追加新轮但未通知 worker：stat 不匹配 → 该会话读来源。
    h.log.appendTurnStart(fixture.s1, 't6', '新词ALPHA 出现在新轮')
    h.log.appendTurnEnd(fixture.s1, { id: 't6', text: 'new answer ALPHA', status: 'done', changes: [] })
    const staleResult = engineQuery(engine, h, '新词ALPHA')
    expect(staleResult).toEqual(scan(h, '新词ALPHA'))
    expect(staleResult.hits).toHaveLength(1)
    expect(engine.stats().staleSessions).toBeGreaterThanOrEqual(1)
    expect(engine.stats().pendingJobs).toBeGreaterThanOrEqual(1)

    engine.touch([fixture.s1])
    drain(engine)
    expect(engine.stats().staleSessions).toBe(0)
    expect(engine.stats().pendingJobs).toBe(0)

    const after = engine.sourceRecord(fixture.s1)
    const fileBytes = readFileSync(join(h.sessionsDir, fixture.s1, 'events.jsonl'))
    expect(after?.contentHash).toBe(sha256(fileBytes))
    expect(after?.branchId).not.toBe(before?.branchId)
    expect(after?.turnCount).toBe(before!.turnCount + 1)

    engine.counters.ftsQueries = 0
    engine.counters.sourceScans = 0
    const indexedResult = engineQuery(engine, h, '新词ALPHA')
    expect(indexedResult).toEqual(scan(h, '新词ALPHA'))
    expect(indexedResult.hits).toHaveLength(1)
    expect(engine.counters.ftsQueries).toBeGreaterThan(0)
    expect(engine.counters.sourceScans).toBe(0)
    engine.close()
  })

  it('drops rewound turns from the index and updates branch_id after reindex', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)
    const before = engine.sourceRecord(fixture.s3)

    // 回退掉 b3（含「新分支词」）：未通知时读来源看到零命中。
    h.log.appendBranch(fixture.s3, 'b1', 'b3')
    expect(engineQuery(engine, h, '新分支词')).toEqual(scan(h, '新分支词'))
    expect(engineQuery(engine, h, '新分支词').hits).toHaveLength(0)

    engine.touch([fixture.s3])
    drain(engine)
    const after = engine.sourceRecord(fixture.s3)
    expect(after?.branchId).not.toBe(before?.branchId)

    engine.counters.ftsQueries = 0
    engine.counters.sourceScans = 0
    const indexed = engineQuery(engine, h, '新分支词')
    expect(indexed).toEqual(scan(h, '新分支词'))
    expect(indexed.hits).toHaveLength(0)
    // 索引路径直接得出零命中（旧分支文档已随整会话替换删除），不需要回退扫描。
    expect(engine.counters.sourceScans).toBe(0)
    expect(engine.counters.ftsQueries).toBeGreaterThan(0)

    // 被回退轮次里的独有词同样查不到；保留轮次仍可命中。
    expect(engineQuery(engine, h, 'REVERTED_ONLY_TOKEN')).toEqual(scan(h, 'REVERTED_ONLY_TOKEN'))
    expect(engineQuery(engine, h, '旧分支词')).toEqual(scan(h, '旧分支词'))
    expect(engineQuery(engine, h, '旧分支词').hits).toHaveLength(1)
    engine.close()
  })

  it('supports newly created (forked-like) sessions via stale scan and after touch', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    const forked = h.store.createSession({
      projectId: h.project.id,
      title: '分支标题',
      channelId: 'ch-1',
      modelId: 'm-1',
      parentSessionId: fixture.s1,
    }).id
    h.log.appendTurnStart(forked, 'f1', '分叉会话保留的轮次 FORK_TOKEN')
    h.log.appendTurnEnd(forked, { id: 'f1', text: '分叉回答', status: 'done', changes: [] })

    // 新会话无行 → stale → 来源扫描即可命中；父会话不受影响。
    const beforeTouch = engineQuery(engine, h, 'FORK_TOKEN')
    expect(beforeTouch).toEqual(scan(h, 'FORK_TOKEN'))
    expect(beforeTouch.hits.map((hit) => hit.sessionId)).toEqual([forked])

    engine.touch([forked])
    drain(engine)
    engine.counters.ftsQueries = 0
    engine.counters.sourceScans = 0
    const afterTouch = engineQuery(engine, h, 'FORK_TOKEN')
    expect(afterTouch).toEqual(scan(h, 'FORK_TOKEN'))
    expect(afterTouch.hits[0]?.sessionTitle).toBe('分支标题')
    expect(engine.counters.sourceScans).toBe(0)
    expect(engine.sourceRecord(forked)?.state).toBe('indexed')
    engine.close()
  })

  it('keeps titles from the live descriptor snapshot (rename requires no reindex)', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    h.store.renameSession(fixture.s1, '改名后的标题')
    const result = engineQuery(engine, h, 'Startup Timeout')
    expect(result).toEqual(scan(h, 'Startup Timeout'))
    expect(result.hits[0]?.sessionId).toBe(fixture.s1)
    expect(result.hits[0]?.sessionTitle).toBe('改名后的标题')
    expect(engine.sourceRecord(fixture.s1)?.contentHash).toBe(
      sha256(readFileSync(join(h.sessionsDir, fixture.s1, 'events.jsonl'))),
    )
    engine.close()
  })

  it('removes rows on remove() and cleans orphan rows on sync()', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    engine.remove([fixture.s2])
    expect(engine.sourceRecord(fixture.s2)).toBeUndefined()
    // remove 同时清 session_docs 与其 FTS 条目（外部内容表靠触发器同步）。
    {
      const raw = new Database(h.dbPath)
      try {
        raw.pragma('temp_store = MEMORY')
        raw.pragma("cipher='sqlcipher'")
        raw.pragma('legacy=4')
        raw.pragma(`key='${TEST_KEY.toString('base64')}'`)
        expect(
          raw.prepare('SELECT count(*) AS n FROM session_docs WHERE session_id = ?').get(fixture.s2),
        ).toEqual({ n: 0 })
        expect(
          raw
            .prepare('SELECT count(*) AS n FROM session_docs_fts WHERE session_docs_fts MATCH ?')
            .get('"🚀部署"'),
        ).toEqual({ n: 0 })
      } finally {
        raw.close()
      }
    }
    h.store.removeSessions([fixture.s2])
    expect(engineQuery(engine, h, '数据库迁移')).toEqual(scan(h, '数据库迁移'))

    // 未通知 remove 的删除：sync 以当前成员为准清理孤儿行。
    h.store.removeSessions([fixture.s8])
    const ids = h.store.listAllSessions().map((session) => session.id)
    engine.syncSessions(ids)
    drain(engine)
    expect(engine.sourceRecord(fixture.s8)).toBeUndefined()
    expect(engineQuery(engine, h, '关键词')).toEqual(scan(h, '关键词'))
    engine.close()
  })

  it('re-checks stat before commit and discards results that changed mid-read', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    let armed = false
    let modified = false
    const engine = makeEngine(h, {
      hooks: {
        afterSessionRead: (sessionId) => {
          if (!armed || modified || sessionId !== fixture.s1) return
          modified = true
          h.log.appendTurnStart(fixture.s1, 't8', '第二次修改 SECOND_CHANGE')
          h.log.appendTurnEnd(fixture.s1, {
            id: 't8',
            text: 'ok second',
            status: 'done',
            changes: [],
          })
        },
      },
    })
    indexAll(engine, h)
    const before = engine.sourceRecord(fixture.s1)

    armed = true
    h.log.appendTurnStart(fixture.s1, 't7', '第一次修改 FIRST_CHANGE')
    h.log.appendTurnEnd(fixture.s1, { id: 't7', text: 'ok first', status: 'done', changes: [] })
    engine.touch([fixture.s1])
    drain(engine)

    expect(modified).toBe(true)
    const after = engine.sourceRecord(fixture.s1)
    const fileBytes = readFileSync(join(h.sessionsDir, fixture.s1, 'events.jsonl'))
    expect(after?.contentHash).toBe(sha256(fileBytes))
    expect(after?.turnCount).toBe(before!.turnCount + 2)
    expect(engine.stats().staleSessions).toBe(0)
    expect(engineQuery(engine, h, 'SECOND_CHANGE')).toEqual(scan(h, 'SECOND_CHANGE'))
    expect(engineQuery(engine, h, 'SECOND_CHANGE').hits).toHaveLength(1)
    engine.close()
  })

  it('discards a prepared session removed after read but before commit (commit-time member check)', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    let armed = false
    let engine: SearchIndexEngine | null = null
    engine = makeEngine(h, {
      hooks: {
        afterSessionRead: (sessionId) => {
          if (!armed || sessionId !== fixture.s1) return
          armed = false
          engine?.remove([fixture.s1])
        },
      },
    })
    indexAll(engine, h)

    h.log.appendTurnStart(fixture.s1, 't7', '提交前被删的词 COMMIT_REMOVE_TOKEN')
    h.log.appendTurnEnd(fixture.s1, { id: 't7', text: 'ok', status: 'done', changes: [] })
    engine.touch([fixture.s1])
    armed = true
    drain(engine)

    // 读取后、提交前被 remove：本次结果被丢弃，不写回索引行/文档。
    expect(armed).toBe(false)
    expect(engine.sourceRecord(fixture.s1)).toBeUndefined()
    expect(engineQuery(engine, h, 'COMMIT_REMOVE_TOKEN')).toEqual(scan(h, 'COMMIT_REMOVE_TOKEN'))
    engine.close()
  })

  it('drops a queued job if the session was removed before the batch runs', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    h.log.appendTurnStart(fixture.s1, 't7', '排队后被删的词 REMOVED_BEFORE_BATCH')
    h.log.appendTurnEnd(fixture.s1, { id: 't7', text: 'ok', status: 'done', changes: [] })
    engine.touch([fixture.s1])
    engine.remove([fixture.s1])
    drain(engine)
    expect(engine.sourceRecord(fixture.s1)).toBeUndefined()
    expect(engine.stats().staleSessions).toBe(0)
    // 会话已不在成员集：查询走来源扫描，结果仍与扫描一致。
    expect(engineQuery(engine, h, 'REMOVED_BEFORE_BATCH')).toEqual(scan(h, 'REMOVED_BEFORE_BATCH'))
    engine.close()
  })

  it('rolls back the batch on commit failure and keeps the old rows until retry succeeds', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    let armFailure = false
    const engine = makeEngine(h, {
      hooks: {
        beforeSessionCommit: () => {
          if (armFailure) {
            armFailure = false
            throw new Error('injected commit failure')
          }
        },
      },
    })
    indexAll(engine, h)
    const before = engine.sourceRecord(fixture.s1)

    h.log.appendTurnStart(fixture.s1, 't7', '事务失败后重试 RETRY_WORD')
    h.log.appendTurnEnd(fixture.s1, { id: 't7', text: 'ok', status: 'done', changes: [] })
    engine.touch([fixture.s1])
    armFailure = true
    engine.processPendingBatch()

    // 事务回滚：旧行未变、会话仍在过期集合里等待重试。
    const rolledBack = engine.sourceRecord(fixture.s1)
    expect(rolledBack?.contentHash).toBe(before?.contentHash)
    expect(engine.stats().staleSessions).toBeGreaterThanOrEqual(1)
    expect(engine.stats().pendingJobs).toBe(1)
    expect(engineQuery(engine, h, 'RETRY_WORD')).toEqual(scan(h, 'RETRY_WORD'))

    drain(engine)
    const retried = engine.sourceRecord(fixture.s1)
    expect(retried?.contentHash).toBe(
      sha256(readFileSync(join(h.sessionsDir, fixture.s1, 'events.jsonl'))),
    )
    engine.close()
  })

  it('reconciles after an unclean shutdown and records clean shutdown on shutdown()', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)
    expect(engine.describe().wasCleanShutdown).toBe(false)

    // 模拟崩溃前写盘但未通知：直接 close（不写 last_clean_shutdown）。
    h.log.appendTurnStart(fixture.s1, 't9', '崩溃重启后新词 RESTART_WORD')
    h.log.appendTurnEnd(fixture.s1, { id: 't9', text: 'ok', status: 'done', changes: [] })
    engine.close()

    const reopened = makeEngine(h)
    expect(reopened.describe().wasCleanShutdown).toBe(false)
    expect(engineQuery(reopened, h, 'RESTART_WORD')).toEqual(scan(h, 'RESTART_WORD'))
    expect(engineQuery(reopened, h, 'RESTART_WORD').hits).toHaveLength(1)
    // sync 补偿：以当前成员为准重新核验 stat 并重建。
    indexAll(reopened, h)
    expect(reopened.sourceRecord(fixture.s1)?.turnCount).toBe(6)
    expect(reopened.stats().staleSessions).toBe(0)
    expect(engineQuery(reopened, h, 'RESTART_WORD')).toEqual(scan(h, 'RESTART_WORD'))
    reopened.shutdown()

    const clean = makeEngine(h)
    expect(clean.describe().wasCleanShutdown).toBe(true)
    clean.shutdown()
  })

  it('rebuilds with a rotated key, deleting old db files', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)
    expect(engine.sourceRecord(fixture.s4)?.state).toBe('failed')

    const newKey = Buffer.alloc(32, 0x77)
    engine.rebuild({ key: newKey, keyId: 'key-2' })
    expect(engine.describe().keyId).toBe('key-2')
    expect(engine.stats().pendingJobs).toBeGreaterThan(0)
    drain(engine)
    expect(engine.stats().pendingJobs).toBe(0)
    expect(engine.stats().indexedSessions).toBe(6)
    expect(engine.sourceRecord(fixture.s4)?.state).toBe('failed')
    for (const query of ['启动', '数据库', '相同关键词', '新分支词']) {
      expect(engineQuery(engine, h, query)).toEqual(scan(h, query))
    }
    engine.close()

    // 旧密钥打不开新库（文件被替换）。
    let oldKeyError: unknown
    try {
      makeEngine(h, { key: TEST_KEY })
    } catch (error) {
      oldKeyError = error
    }
    expect(oldKeyError).toBeInstanceOf(SearchIndexEngineError)
    expect((oldKeyError as SearchIndexEngineError).code).toBe('KEY_OR_CORRUPT')

    const reopened = makeEngine(h, { key: newKey, keyId: 'key-2' })
    expect(reopened.describe().keyId).toBe('key-2')
    reopened.close()
  })

  it('falls back to source scan on FTS query errors and on JS verification mismatch', () => {
    const h = createHarness()
    buildRichFixture(h)
    const setup = makeEngine(h)
    indexAll(setup, h)
    setup.shutdown()

    const driverWithFtsAll = (all: (statement: SqliteStatement) => unknown[]): SqliteDriver => {
      return (filename) => {
        const real = new Database(filename) as unknown as SqliteDatabase
        return {
          pragma: (source, options) => real.pragma(source, options),
          exec: (source) => real.exec(source),
          close: () => real.close(),
          prepare: (source) => {
            const statement = real.prepare(source)
            if (source.includes('session_docs_fts MATCH')) {
              return {
                run: (...params: unknown[]) => statement.run(...params),
                get: (...params: unknown[]) => statement.get(...params),
                all: (...params: unknown[]) => {
                  void params
                  return all(statement)
                },
              }
            }
            return statement
          },
        }
      }
    }

    // FTS 查询抛错：整会话回退来源扫描，结果仍与扫描一致，并记录错误码。
    const throwing = makeEngine(h, {
      driver: driverWithFtsAll(() => {
        throw new Error('injected fts error')
      }),
    })
    throwing.counters.ftsQueries = 0
    throwing.counters.sourceScans = 0
    const thrownResult = engineQuery(throwing, h, '数据库迁移')
    expect(thrownResult).toEqual(scan(h, '数据库迁移'))
    expect(thrownResult.hits.length).toBeGreaterThan(0)
    expect(throwing.counters.ftsQueries).toBeGreaterThan(0)
    expect(throwing.counters.sourceScans).toBeGreaterThan(0)
    expect(throwing.getLastErrorCode()).toBe('FTS_ERROR')
    throwing.close()

    // FTS 候选通不过 JS 复核（伪候选）：该会话回退来源扫描，结果不变。
    const mismatching = makeEngine(h, {
      driver: driverWithFtsAll(() => [
        { turn_id: 'bogus', turn_index: 1, field: 'user', text: '与查询无关的占位文本' },
      ]),
    })
    mismatching.counters.sourceScans = 0
    const mismatchResult = engineQuery(mismatching, h, '数据库迁移')
    expect(mismatchResult).toEqual(scan(h, '数据库迁移'))
    expect(mismatching.counters.sourceScans).toBeGreaterThan(0)
    mismatchResult.hits.forEach((hit) => expect(hit.turnId).not.toBe('bogus'))
    expect(mismatching.getLastErrorCode()).toBe('FTS_ERROR')
    mismatching.close()
  })

  it('recreates a structurally corrupt database after the key is confirmed valid', () => {
    const h = createHarness()
    const fixture = buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)
    engine.close()

    // 破坏文件尾部页面（保留可读的 sqlite_master）：密钥正确但结构损坏。
    const size = statSync(h.dbPath).size
    const fd = readFileSync(h.dbPath)
    const corruptOffset = Math.max(4096, Math.floor(size / 2))
    fd.fill(0xaa, corruptOffset, Math.min(size, corruptOffset + 2048))
    writeFileSync(h.dbPath, fd)
    rmSync(`${h.dbPath}-wal`, { force: true })
    rmSync(`${h.dbPath}-shm`, { force: true })

    const rebuilt = makeEngine(h)
    expect(rebuilt.describe().keyId).toBe(TEST_KEY_ID)
    expect(rebuilt.stats().indexedSessions).toBe(0)
    indexAll(rebuilt, h)
    expect(rebuilt.sourceRecord(fixture.s1)?.state).toBe('indexed')
    expect(engineQuery(rebuilt, h, '数据库迁移')).toEqual(scan(h, '数据库迁移'))
    rebuilt.close()
  })

  it('treats a persisted READ_FAILED row as stale (source scan), not as permanently skipped', () => {
    const h = createHarness()
    const session = h.store.createSession({
      projectId: h.project.id,
      title: 'read failure fallback',
      channelId: 'ch-1',
      modelId: 'm-1',
    }).id
    h.log.appendTurnStart(session, 't1', 'READ_FAILED_TOKEN 查询词')
    h.log.appendTurnEnd(session, { id: 't1', text: '正常命中', status: 'done', changes: [] })
    const engine = makeEngine(h)
    indexAll(engine, h)
    engine.close()

    // 模拟先前一次索引写入的瞬时 READ_FAILED 记录（stat 未变，内容其实可读）。
    const raw = new Database(h.dbPath)
    try {
      raw.pragma('temp_store = MEMORY')
      raw.pragma("cipher='sqlcipher'")
      raw.pragma('legacy=4')
      raw.pragma(`key='${TEST_KEY.toString('base64')}'`)
      raw
        .prepare(
          "UPDATE session_sources SET state = 'failed', error_code = 'READ_FAILED' WHERE session_id = ?",
        )
        .run(session)
    } finally {
      raw.close()
    }

    const reopened = makeEngine(h)
    const result = engineQuery(reopened, h, 'READ_FAILED_TOKEN')
    expect(result).toEqual(scan(h, 'READ_FAILED_TOKEN'))
    expect(result.hits).toHaveLength(1)
    expect(result.skipped).toBe(0)
    reopened.close()
  })

  it('runs one global FTS query per search instead of per-session MATCH loop', () => {
    const h = createHarness()
    buildRichFixture(h)
    const engine = makeEngine(h)
    indexAll(engine, h)

    engine.counters.ftsQueries = 0
    engine.counters.sourceScans = 0
    expect(engineQuery(engine, h, '数据库')).toEqual(scan(h, '数据库'))
    expect(engine.counters.ftsQueries).toBe(1)
    expect(engine.counters.sourceScans).toBe(0)

    engine.counters.ftsQueries = 0
    expect(engineQuery(engine, h, '不存在词')).toEqual(scan(h, '不存在词'))
    expect(engine.counters.ftsQueries).toBe(1)
    engine.close()
  })

  it('respects configurable batch limits and isolates an oversized session in its own batch', () => {
    const h = createHarness()
    const ids: string[] = []
    for (let i = 0; i < 5; i += 1) {
      const id = h.store.createSession({
        projectId: h.project.id,
        title: `批次-${i}`,
        channelId: 'ch-1',
        modelId: 'm-1',
      }).id
      ids.push(id)
      h.log.appendTurnStart(id, `t-${i}`, `批次关键词 第${i}条`)
      h.log.appendTurnEnd(id, { id: `t-${i}`, text: `回复 ${i}`, status: 'done', changes: [] })
    }
    const huge = h.store.createSession({
      projectId: h.project.id,
      title: '超大单会话',
      channelId: 'ch-1',
      modelId: 'm-1',
    }).id
    h.log.appendTurnStart(huge, 'huge-t1', `HUGE_MARKER ${'大文本内容'.repeat(20_000)}`)
    h.log.appendTurnEnd(huge, { id: 'huge-t1', text: '完成', status: 'done', changes: [] })

    const built: string[] = []
    const engine = makeEngine(h, {
      batchLimits: { maxSessions: 2, maxTextBytes: 1024, maxDurationMs: 60_000 },
      hooks: { afterSessionRead: (id) => built.push(id) },
    })
    engine.syncSessions([huge, ...ids])
    // 第一轮：超大单会话远超字节预算，独占一批。
    expect(engine.processPendingBatch()).toBe(true)
    expect(built).toEqual([huge])
    // 后续每批最多 2 个会话（maxSessions）。
    expect(engine.processPendingBatch()).toBe(true)
    expect(built).toHaveLength(3)
    expect(engine.processPendingBatch()).toBe(true)
    expect(built).toHaveLength(5)
    expect(engine.processPendingBatch()).toBe(false)
    expect(built).toHaveLength(6)
    expect(engine.stats()).toMatchObject({ indexedSessions: 6, pendingJobs: 0, staleSessions: 0 })
    expect(engineQuery(engine, h, 'HUGE_MARKER')).toEqual(scan(h, 'HUGE_MARKER'))
    engine.close()
  })

  it('skips full quick_check on clean-shutdown reopen and runs it after an unclean close', () => {
    const h = createHarness()
    buildRichFixture(h)
    const first = makeEngine(h)
    indexAll(first, h)
    first.shutdown()

    const countingDriver = (): { driver: SqliteDriver; counts: { quickChecks: number } } => {
      const counts = { quickChecks: 0 }
      const driver: SqliteDriver = (filename) => {
        const real = new Database(filename) as unknown as SqliteDatabase
        return {
          pragma: (source, options) => {
            if (/quick_check/i.test(source)) counts.quickChecks += 1
            return real.pragma(source, options)
          },
          exec: (source) => real.exec(source),
          prepare: (source) => real.prepare(source),
          close: () => real.close(),
        }
      }
      return { driver, counts }
    }

    const clean = countingDriver()
    const reopened = makeEngine(h, { driver: clean.driver })
    expect(clean.counts.quickChecks).toBe(0)
    expect(engineQuery(reopened, h, '数据库')).toEqual(scan(h, '数据库'))
    reopened.close()

    // close() 不写 clean 标记（等同异常退出）：下次打开必须做完整性检查。
    const unclean = countingDriver()
    const afterCrash = makeEngine(h, { driver: unclean.driver })
    expect(unclean.counts.quickChecks).toBe(1)
    afterCrash.close()
  })
})

it('diagnostics() 返回 SQLite 页级纯数字统计', () => {
  const h = createHarness()
  buildRichFixture(h)
  const engine = makeEngine(h)
  indexAll(engine, h)
  const diag = engine.diagnostics()
  expect(diag.sqlitePages).toBeGreaterThan(0)
  expect(diag.sqlitePageSize).toBeGreaterThan(0)
  expect(diag.sqliteCachePages).toBeGreaterThan(0)
  engine.close()
})
