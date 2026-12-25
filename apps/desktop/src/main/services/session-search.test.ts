import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@nioma/protocol'
import { ProjectSessionStore } from './project-session-store'
import { SessionLog } from './session-log'
import type { SessionSearchOptions } from './session-search-core'
import {
  exportSessionJson,
  exportSessionMarkdown,
  makeSnippet,
  searchSessions,
  searchSessionsWithIndex,
} from './session-search'

let tempRoot: string | null = null

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

function harness() {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-search-'))
  const projectRoot = join(tempRoot, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const store = new ProjectSessionStore(join(tempRoot, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const log = new SessionLog(join(tempRoot, 'sessions'))
  const session = store.createSession({
    projectId: project.id,
    title: '修复启动问题',
    channelId: 'ch-1',
    modelId: 'm-1',
  })
  return { store, log, project, session, dir: join(tempRoot, 'sessions', session.id) }
}

function seed(
  log: SessionLog,
  sessionId: string,
  turns: Array<{ id: string; input: string; text: string; steps?: unknown[] }>,
) {
  for (const turn of turns) {
    log.appendTurnStart(sessionId, turn.id, turn.input)
    log.appendTurnEnd(sessionId, {
      id: turn.id,
      text: turn.text,
      status: 'done',
      changes: [],
      steps: (turn.steps ?? []) as never,
    })
  }
}

describe('searchSessions', () => {
  it('matches user input, replies and tool output, case-insensitively', () => {
    const h = harness()
    seed(h.log, h.session.id, [
      { id: 't1', input: '为什么启动这么慢', text: '先看 Vite 配置' },
      {
        id: 't2',
        input: '跑一下测试',
        text: '全部通过',
        steps: [
          {
            id: 's1',
            name: 'bash',
            input: {},
            status: 'ok',
            output: 'FAIL src/launch.test.ts > startup timeout',
          },
        ],
      },
    ])

    const result = searchSessions({ store: h.store, log: h.log }, 'STARTUP')

    expect(result.scanned).toBe(1)
    expect(result.hits.map((hit) => `${hit.field}:${hit.turnId}`)).toEqual(['tool:t2'])
    expect(result.hits[0]?.turnNumber).toBe(2)
  })

  it('ignores turns that were rewound off the current branch', () => {
    const h = harness()
    seed(h.log, h.session.id, [
      { id: 't1', input: '旧方案：删掉缓存目录', text: '好的' },
      { id: 't2', input: '换个思路', text: '好' },
    ])
    // 回退到 t1 之后：t2 离开当前分支。
    h.log.appendBranch(h.session.id, 't1', 't2')
    h.log.appendTurnStart(h.session.id, 't1', '旧方案：删掉缓存目录')
    h.log.appendTurnEnd(h.session.id, { id: 't1', text: '好的', status: 'done', changes: [] })

    expect(searchSessions({ store: h.store, log: h.log }, '缓存').hits).toHaveLength(1)

    // 回退掉第一轮之后，旧方案不再出现在结果里。
    h.log.appendBranch(h.session.id, null, 't1')
    expect(searchSessions({ store: h.store, log: h.log }, '缓存').hits).toHaveLength(0)
  })

  it('counts an unreadable log as skipped instead of failing the search', () => {
    const h = harness()
    seed(h.log, h.session.id, [{ id: 't1', input: '正常会话', text: 'ok' }])

    const brokenDir = join(tempRoot!, 'sessions', 'broken')
    mkdirSync(brokenDir, { recursive: true })
    writeFileSync(
      join(brokenDir, 'events.jsonl'),
      `${JSON.stringify({ type: 'session/header', formatVersion: SESSION_FORMAT_VERSION + 1, createdAt: 1 })}\n`,
      'utf8',
    )
    h.store.createSession({
      id: 'broken',
      projectId: h.project.id,
      title: '未来版本',
      channelId: 'ch-1',
      modelId: 'm-1',
    })

    const result = searchSessions({ store: h.store, log: h.log }, '正常')

    expect(result.skipped).toBe(1)
    expect(result.hits).toHaveLength(1)
  })

  it('caps hits and reports truncation', () => {
    const h = harness()
    seed(
      h.log,
      h.session.id,
      Array.from({ length: 12 }, (_, index) => ({
        id: `t${index}`,
        input: `第 ${index} 次提到缓存`,
        text: 'ok',
      })),
    )

    const result = searchSessions({ store: h.store, log: h.log }, '缓存', { limit: 3 })

    expect(result.hits).toHaveLength(3)
    expect(result.truncated).toBe(true)
  })

  it('filters by project and mode, and returns nothing for an empty query', () => {
    const h = harness()
    seed(h.log, h.session.id, [{ id: 't1', input: '项目里的关键词', text: 'ok' }])
    const chat = h.store.createSession({
      mode: 'chat',
      projectId: h.project.id,
      title: '闲聊',
      channelId: 'ch-1',
      modelId: 'm-1',
    })

    expect(searchSessions({ store: h.store, log: h.log }, '关键词', { mode: 'chat' }).hits).toHaveLength(0)
    expect(searchSessions({ store: h.store, log: h.log }, '关键词', { projectId: 'other' }).hits).toHaveLength(0)
    expect(searchSessions({ store: h.store, log: h.log }, '   ')).toEqual({
      hits: [],
      scanned: 0,
      skipped: 0,
      truncated: false,
    })
    void chat
  })
})

describe('makeSnippet', () => {
  it('folds whitespace and reports the highlight offset inside the snippet', () => {
    const text = '第一行\n\n第二行 里有   关键词 还有后文'
    const index = text.indexOf('关键词')
    const { snippet, matchStart } = makeSnippet(text, index, '关键词'.length, 6)

    expect(snippet).not.toContain('\n')
    expect(snippet.slice(matchStart, matchStart + 3)).toBe('关键词')
  })

  it('marks truncation on both sides', () => {
    const text = `${'a'.repeat(100)}needle${'b'.repeat(100)}`
    const { snippet, matchStart } = makeSnippet(text, 100, 6, 10)

    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
    expect(snippet.slice(matchStart, matchStart + 6)).toBe('needle')
  })
})

describe('export', () => {
  it('writes a readable markdown with turns, changes and the scope note', () => {
    const h = harness()
    h.log.appendTurnStart(h.session.id, 't1', '修一下启动')
    h.log.appendTurnEnd(h.session.id, {
      id: 't1',
      text: '改好了',
      status: 'done',
      changes: [{ path: '/p/src/app.ts', added: 3, removed: 1 }],
      deliverables: [{ path: 'src/app.ts', note: '修好了启动' }],
    })

    const markdown = exportSessionMarkdown({ store: h.store, log: h.log }, h.session.id)

    expect(markdown).toContain('# 修复启动问题')
    expect(markdown).toContain('## 第 1 轮')
    expect(markdown).toContain('> 修一下启动')
    expect(markdown).toContain('src/app.ts` +3/-1')
    expect(markdown).toContain('修好了启动')
    expect(markdown).toContain('不含思维链、diff 全文、附件内容')
  })

  it('exports the questions and the picks, not just “已回答”', () => {
    const h = harness()
    h.log.appendTurnStart(h.session.id, 't1', '装技能')
    h.log.appendInteraction(h.session.id, {
      id: 'q1',
      turnId: 't1',
      kind: 'ask_user',
      verdict: 'answered',
      source: 'user',
      answers: [
        { header: '怎么继续', question: '执行和写文件都被拦住了，你希望怎么处理？', picks: ['我去修授权，然后你再装'] },
        { header: '作用范围', question: '装成项目级还是全局？', picks: ['全局（所有项目生效）'] },
      ],
      at: 1,
    })
    h.log.appendTurnEnd(h.session.id, { id: 't1', text: '好', status: 'done', changes: [] })

    const markdown = exportSessionMarkdown({ store: h.store, log: h.log }, h.session.id)

    expect(markdown).toContain('- 回答问题')
    expect(markdown).toContain('问：怎么继续 → 答：我去修授权，然后你再装')
    expect(markdown).toContain('问：作用范围 → 答：全局（所有项目生效）')
  })

  it('exports JSON with a format version and the full turns', () => {
    const h = harness()
    seed(h.log, h.session.id, [{ id: 't1', input: '问', text: '答' }])

    const parsed = JSON.parse(exportSessionJson({ store: h.store, log: h.log }, h.session.id)) as {
      formatVersion: number
      turns: Array<{ id: string }>
    }

    expect(parsed.formatVersion).toBe(1)
    expect(parsed.turns.map((turn) => turn.id)).toEqual(['t1'])
  })

  it('rejects an unknown session', () => {
    const h = harness()
    expect(() => exportSessionMarkdown({ store: h.store, log: h.log }, 'missing')).toThrow('会话不存在')
  })

  it('exports quoted excerpts with their source', () => {
    const h = harness()
    h.log.appendTurnStart(h.session.id, 't1', '解释一下这句', [], [], {
      quotes: [{ text: '被引用的原文', role: 'assistant', turnId: 't0', turnNumber: 1 }],
    })
    h.log.appendTurnEnd(h.session.id, { id: 't1', text: '好的', status: 'done', changes: [] })

    const markdown = exportSessionMarkdown({ store: h.store, log: h.log }, h.session.id)
    expect(markdown).toContain('> **引用 1 · Nioma · 第 1 轮**')
    expect(markdown).toContain('> 被引用的原文')
  })
})

describe('searchSessions per-session cap', () => {
  it('reports truncation when one session has more hits than its cap and allows raising it', () => {
    const h = harness()
    seed(
      h.log,
      h.session.id,
      Array.from({ length: 8 }, (_, index) => ({
        id: `t${index + 1}`,
        input: `相同关键词 第 ${index + 1} 轮`,
        text: '回答',
      })),
    )

    const capped = searchSessions({ store: h.store, log: h.log }, '相同关键词')
    expect(capped.hits).toHaveLength(5)
    expect(capped.truncated).toBe(true)

    const more = searchSessions({ store: h.store, log: h.log }, '相同关键词', {
      perSessionLimit: 10,
    })
    expect(more.hits).toHaveLength(8)
    expect(more.truncated).toBe(false)
    expect(more.hits[0]?.mode).toBe(h.session.mode)
  })
})

describe('searchSessionsWithIndex', () => {
  it('passes the same filtered/sorted session snapshot and uses the index result', async () => {
    const h = harness()
    seed(h.log, h.session.id, [{ id: 't1', input: '索引命中词', text: '回答' }])
    const calls: Array<{
      query: string
      options: SessionSearchOptions
      sessions: unknown
    }> = []
    const indexed = { hits: [], scanned: 1, skipped: 0, truncated: false }
    const result = await searchSessionsWithIndex(
      {
        store: h.store,
        log: h.log,
        index: {
          search: async (input) => {
            calls.push(input)
            return indexed
          },
        },
      },
      '索引命中词',
      { limit: 3, mode: 'agent' },
    )

    expect(result).toBe(indexed)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ query: '索引命中词', options: { limit: 3, mode: 'agent' } })
    expect(calls[0]?.sessions).toEqual([
      { id: h.session.id, title: '修复启动问题', projectId: h.project.id, mode: 'agent' },
    ])
  })

  it('falls back to direct scanning with an identical result when the index returns null or throws', async () => {
    const h = harness()
    seed(h.log, h.session.id, [{ id: 't1', input: '回退关键词', text: '回答' }])
    const expected = searchSessions({ store: h.store, log: h.log }, '回退关键词')

    const nullIndex = await searchSessionsWithIndex(
      { store: h.store, log: h.log, index: { search: async () => null } },
      '回退关键词',
    )
    expect(nullIndex).toEqual(expected)

    const failing = await searchSessionsWithIndex(
      {
        store: h.store,
        log: h.log,
        index: {
          search: async () => {
            throw new Error('index failed')
          },
        },
      },
      '回退关键词',
    )
    expect(failing).toEqual(expected)

    // 未提供索引：与原有 searchSessions 完全一致。
    expect(await searchSessionsWithIndex({ store: h.store, log: h.log }, '回退关键词')).toEqual(
      expected,
    )
  })
})
