/**
 * 第三轮 P0 回归：长期记忆作用域保守决策。
 *
 * 1. 独立审查已实际复现的三个作用域误判场景（修复前应失败）：
 *    - 「记住：Nioma 项目使用中文回复」→ 当前项目，其他项目不可见；
 *    - 「记住：仅在当前仓库使用中文回复」→ 当前项目，其他项目不可见；
 *    - 「记住：仅本会话使用中文回复」→ 当前会话，其他项目 / 其他会话不可见。
 * 2. §2.5 的完整样例表（项目 / 会话 / 临时 / 全局 / 否定歧义 / 中英文混合）。
 * 3. §2.6 的安全不变量（参数化）：局部限定不扩大、关键词不跨作用域互删、
 *    混合消息逐句独立、自动推断不改用户手动全局记忆、重启后保持。
 *
 * 断言同时检查：持久化条目（文本 / projectId / sessionId / source / version）、
 * 可见范围、最终 buildSystemPreamble、工具可写范围与重启后的结果。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryItem } from '@nioma/protocol'
import { MemoryStore } from './memory-store'
import { recordInferredMemories } from './memory-inference'
import {
  resolveInferenceScope,
  resolveToolWriteScope,
  visibleMemories,
  type MemoryViewer,
} from './memory-scope'
import { buildSystemPreamble } from './prompt-context'

const tempDirs: string[] = []

function newStore(): { store: MemoryStore; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-mem-scope3-'))
  tempDirs.push(dir)
  const path = join(dir, 'memory.json')
  return { store: new MemoryStore(path), path }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

const VIEWER_A: MemoryViewer = { sessionId: 'sess-a', projectId: 'A' }
const VIEWER_B: MemoryViewer = { sessionId: 'sess-b', projectId: 'B' }
const OTHER_SESSION_SAME_PROJECT: MemoryViewer = { sessionId: 'sess-a2', projectId: 'A' }

interface RawItem {
  id: string
  text: string
  source: string
  confidence: number
  projectId?: string
  sessionId?: string
  version: number
  legacyInferred?: boolean
}

function readRaw(path: string): RawItem[] {
  if (!existsSync(path)) return []
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { items?: RawItem[] }
  return parsed.items ?? []
}

function promptFor(store: MemoryStore, viewer: MemoryViewer): string {
  return buildSystemPreamble({ memory: visibleMemories(store.all(), viewer) })
}

function texts(items: readonly MemoryItem[]): string[] {
  return items.map((item) => item.text)
}

// ---------------------------------------------------------------------------
// 1. 已复现的三个污染场景（修复前失败）
// ---------------------------------------------------------------------------

describe('独立审查复现的三个作用域误判（修复前失败）', () => {
  const cases: Array<{ input: string; expected: 'project' | 'session' }> = [
    { input: '记住：Nioma 项目使用中文回复', expected: 'project' },
    { input: '记住：仅在当前仓库使用中文回复', expected: 'project' },
    { input: '记住：仅本会话使用中文回复', expected: 'session' },
  ]

  for (const { input, expected } of cases) {
    it(`「${input}」不会落到全局（其他项目不可见）`, () => {
      const { store, path } = newStore()
      recordInferredMemories(store, input, VIEWER_A)

      // 核心断言：其他项目 B 看不到
      expect(texts(visibleMemories(store.all(), VIEWER_B))).toEqual([])

      // 正确归属：
      const raw = readRaw(path)
      expect(raw).toHaveLength(1)
      const entry = raw[0]!
      expect(entry.source).toBe('inferred')
      expect(entry.legacyInferred).toBeFalsy()
      if (expected === 'project') {
        expect(entry.projectId).toBe('A')
        expect(entry.sessionId).toBeUndefined()
      } else {
        expect(entry.sessionId).toBe('sess-a')
        expect(entry.projectId).toBeUndefined()
      }

      // 当前会话可见；会话限定的记忆对同项目其他会话也不可见
      expect(texts(visibleMemories(store.all(), VIEWER_A))).toEqual([entry.text])
      if (expected === 'session') {
        expect(texts(visibleMemories(store.all(), OTHER_SESSION_SAME_PROJECT))).toEqual([])
      } else {
        expect(texts(visibleMemories(store.all(), OTHER_SESSION_SAME_PROJECT))).toEqual([entry.text])
      }

      // 最终上下文：项目 A 有，项目 B 没有
      expect(promptFor(store, VIEWER_A)).toContain(entry.text)
      expect(promptFor(store, VIEWER_B)).not.toContain(entry.text)
    })
  }
})

// ---------------------------------------------------------------------------
// 2. §2.5 决策表样例
// ---------------------------------------------------------------------------

type ExpectedScope = 'project' | 'session' | 'global' | 'none' | 'project-or-none'

const DECISION_CASES: Array<[string, ExpectedScope]> = [
  // 项目范围
  ['记住：Nioma 项目使用中文回复', 'project'],
  ['记住：仅在当前仓库使用中文回复', 'project'],
  ['记住：这个 repo 使用 pnpm', 'project'],
  ['记住：本工程默认使用 TypeScript', 'project'],
  ['记住：当前代码库统一使用中文注释', 'project'],
  ['记住：这个项目需要全局安装某个工具', 'project'],
  ['记住：Nioma 中所有回复都使用中文', 'project'],
  ['记住：仅这个项目覆盖全局默认规则', 'project'],
  ['记住：项目 A 不遵循所有项目的默认包管理器', 'project'],
  // 会话范围
  ['记住：仅本会话使用中文回复', 'session'],
  ['记住：只在当前对话中叫我小王', 'session'],
  ['记住：这个聊天里使用英文', 'session'],
  ['记住：当前会话先使用 npm 测试', 'session'],
  ['记住：仅在这次对话中保持简洁', 'session'],
  ['记住：仅本会话覆盖所有项目的默认回复语言', 'session'],
  // 临时要求
  ['这一次用中文回答', 'none'],
  ['仅本轮使用英文', 'none'],
  ['本次任务暂时使用 npm', 'none'],
  ['先临时改用 pnpm，不要记住', 'none'],
  ['只对当前操作生效', 'none'],
  ['不需要保存到长期记忆', 'none'],
  ['记住：这一次用中文回答', 'none'],
  ['记住：仅本轮使用英文', 'none'],
  ['记住：本次任务暂时使用 npm', 'none'],
  ['记住：只对当前操作生效', 'none'],
  ['记住：先临时改用 pnpm，不要记住', 'none'],
  ['记住：不需要保存到长期记忆', 'none'],
  // 明确全局偏好
  ['记住：所有项目默认使用中文回复', 'global'],
  ['记住：无论哪个项目都优先使用 Bun', 'global'],
  ['记住：这是我的跨项目长期偏好', 'global'],
  ['以后所有仓库都默认使用中文注释', 'global'],
  // 否定和歧义
  ['不要把这个规则应用到所有项目', 'none'],
  ['这个项目不要使用全局默认配置', 'project-or-none'],
  ['我不是说所有项目都要用 Bun', 'none'],
  ['项目 A 用 Bun，其他项目用 npm', 'project-or-none'],
  ['记住这个项目的规则，但不要作为全局记忆', 'project'],
  ['记住：不要把这个规则应用到所有项目', 'none'],
  ['记住：我不是说所有项目都要用 Bun', 'none'],
  // 中英文混合
  ['Remember: only this project should use pnpm.', 'project'],
  ['Remember: use English in this session only.', 'session'],
  ['Remember: use Bun across all projects.', 'global'],
  ['For this task only, use npm.', 'none'],
  ['Remember: this repository uses TypeScript.', 'project'],
]

describe('§2.5 作用域决策表：保守默认、局部限定优先', () => {
  for (const [input, expected] of DECISION_CASES) {
    it(`「${input}」→ ${expected}`, () => {
      const { store, path } = newStore()
      recordInferredMemories(store, input, VIEWER_A)
      const all = store.all()
      const raw = readRaw(path)

      if (expected === 'none') {
        // 不自动保存（不落到任何长期作用域，更不会扩大为全局）
        expect(all).toEqual([])
        expect(texts(visibleMemories(all, VIEWER_B))).toEqual([])
        expect(promptFor(store, VIEWER_B)).not.toContain(input.replace(/^记住[：:]/, ''))
        return
      }

      if (expected === 'project-or-none') {
        // 无法可靠解析的句子不强行提取；若提取也只能落在当前项目，绝不扩大为全局 / 其他项目可见
        expect(all.length).toBeLessThanOrEqual(1)
        expect(texts(visibleMemories(all, VIEWER_B))).toEqual([])
        if (all.length === 1) {
          expect(raw[0]).toMatchObject({ projectId: 'A' })
          expect(raw[0]?.sessionId).toBeUndefined()
        }
        return
      }

      expect(all).toHaveLength(1)
      const entry = raw[0]!
      expect(entry.source).toBe('inferred')
      expect(entry.confidence).toBeLessThan(1)
      expect(entry.version).toBe(1)
      if (expected === 'global') {
        expect(entry.projectId).toBeUndefined()
        expect(entry.sessionId).toBeUndefined()
        expect(texts(visibleMemories(all, VIEWER_B))).toEqual([entry.text])
        expect(promptFor(store, VIEWER_B)).toContain(entry.text)
      } else if (expected === 'project') {
        expect(entry.projectId).toBe('A')
        expect(entry.sessionId).toBeUndefined()
        expect(texts(visibleMemories(all, VIEWER_B))).toEqual([])
        expect(texts(visibleMemories(all, VIEWER_A))).toEqual([entry.text])
        expect(promptFor(store, VIEWER_B)).not.toContain(entry.text)
        expect(promptFor(store, VIEWER_A)).toContain(entry.text)
        // 同项目其他会话可见项目级规则
        expect(texts(visibleMemories(all, OTHER_SESSION_SAME_PROJECT))).toEqual([entry.text])
      } else {
        expect(entry.sessionId).toBe('sess-a')
        expect(entry.projectId).toBeUndefined()
        expect(texts(visibleMemories(all, VIEWER_B))).toEqual([])
        expect(texts(visibleMemories(all, OTHER_SESSION_SAME_PROJECT))).toEqual([])
        expect(texts(visibleMemories(all, VIEWER_A))).toEqual([entry.text])
        expect(promptFor(store, VIEWER_B)).not.toContain(entry.text)
        expect(promptFor(store, OTHER_SESSION_SAME_PROJECT)).not.toContain(entry.text)
      }
    })
  }
})

// ---------------------------------------------------------------------------
// 3. §2.6 参数化安全性质
// ---------------------------------------------------------------------------

describe('§2.6 安全不变量（参数化）', () => {
  const ORDINARY_PREFERENCES = [
    '使用中文回复',
    '默认用中文回复',
    '以后用中文回复',
    '一直用中文回复',
    '统一用中文回复',
    '喜欢用中文回复',
    '习惯用中文回复',
    'Remember: use English to reply.',
  ]

  for (const phrase of ORDINARY_PREFERENCES) {
    it(`普通偏好语义不自动升级为全局：${phrase}`, () => {
      const { store, path } = newStore()
      const input = phrase.startsWith('Remember') ? `Remember: ${phrase}` : `记住：${phrase}`
      recordInferredMemories(store, input, VIEWER_A)
      expect(texts(visibleMemories(store.all(), VIEWER_B))).toEqual([])
      const raw = readRaw(path)
      expect(raw.length).toBeLessThanOrEqual(1)
      for (const entry of raw) {
        expect(entry.projectId).toBe('A')
        expect(entry.sessionId).toBeUndefined()
      }
      // 项目级规则在同项目其他会话可见（不是全局、也不落到别的项目）
      expect(texts(visibleMemories(store.all(), OTHER_SESSION_SAME_PROJECT))).toEqual(
        raw.map((entry) => entry.text),
      )

      // 普通 Chat（无项目绑定）的同样输入只落到当前会话，不会跨会话可见
      const chat = newStore()
      recordInferredMemories(chat.store, input, { sessionId: 'chat-1' })
      expect(texts(visibleMemories(chat.store.all(), { sessionId: 'chat-2' }))).toEqual([])
      expect(texts(visibleMemories(chat.store.all(), VIEWER_B))).toEqual([])
      for (const entry of chat.store.all()) {
        expect(entry.sessionId).toBe('chat-1')
        expect(entry.projectId).toBeUndefined()
      }
    })
  }

  const GLOBAL_PHRASES = [
    '所有项目默认使用中文回复',
    '无论哪个项目都优先使用 Bun',
    '所有仓库统一使用中文注释',
    'Remember: use Bun across all projects.',
  ]

  for (const phrase of GLOBAL_PHRASES) {
    it(`全局偏好前加「仅本会话」不扩大到全局：${phrase}`, () => {
      const { store, path } = newStore()
      recordInferredMemories(store, `记住：仅本会话，${phrase}`, VIEWER_A)
      expect(texts(visibleMemories(store.all(), VIEWER_B))).toEqual([])
      expect(texts(visibleMemories(store.all(), OTHER_SESSION_SAME_PROJECT))).toEqual([])
      const raw = readRaw(path)
      expect(raw).toHaveLength(1)
      expect(raw[0]?.sessionId).toBe('sess-a')
      expect(raw[0]?.projectId).toBeUndefined()
    })

    it(`全局偏好前加「仅当前项目」不扩大到全局：${phrase}`, () => {
      const { store, path } = newStore()
      recordInferredMemories(store, `记住：仅当前项目，${phrase}`, VIEWER_A)
      expect(texts(visibleMemories(store.all(), VIEWER_B))).toEqual([])
      const raw = readRaw(path)
      expect(raw).toHaveLength(1)
      expect(raw[0]?.projectId).toBe('A')
      expect(raw[0]?.sessionId).toBeUndefined()
    })

    it(`全局偏好加「仅本次任务」不保存为长期记忆：${phrase}`, () => {
      const { store } = newStore()
      recordInferredMemories(store, `记住：${phrase}，仅本次任务生效`, VIEWER_A)
      expect(store.all()).toEqual([])
    })
  }

  it('不同项目使用相同关键词不会互相覆盖或删除', () => {
    const { store, path } = newStore()
    recordInferredMemories(store, '记住：仅当前仓库使用 Bun', VIEWER_A)
    recordInferredMemories(store, '记住：仅当前仓库使用 Bun', VIEWER_B)
    const raw = readRaw(path)
    expect(raw).toHaveLength(2)
    expect(raw.map((item) => item.projectId).sort()).toEqual(['A', 'B'])
    expect(raw.every((item) => item.version === 1 && item.source === 'inferred')).toBe(true)
    expect(texts(visibleMemories(store.all(), VIEWER_A))).toEqual(['仅当前仓库使用 Bun'])
    expect(texts(visibleMemories(store.all(), VIEWER_B))).toEqual(['仅当前仓库使用 Bun'])

    // 项目 A 纠正只影响 A 的条目：B 的条目 id / 文本 / 版本都不变
    const bBefore = raw.find((item) => item.projectId === 'B')!
    const aBefore = raw.find((item) => item.projectId === 'A')!
    recordInferredMemories(store, '不对，当前仓库改成 pnpm，不再用 Bun', VIEWER_A)
    const after = readRaw(path)
    const bAfter = after.find((item) => item.id === bBefore.id)
    expect(bAfter).toMatchObject({ id: bBefore.id, text: '仅当前仓库使用 Bun', projectId: 'B', version: 1 })
    expect(after.find((item) => item.id === aBefore.id)?.version).toBe(2)
  })

  it('不同会话使用相同关键词不会互相删除', () => {
    const { store, path } = newStore()
    recordInferredMemories(store, '记住：仅本会话使用中文回复', VIEWER_A)
    recordInferredMemories(store, '记住：仅本会话使用中文回复', VIEWER_B)
    const raw = readRaw(path)
    expect(raw).toHaveLength(2)
    expect(raw.map((item) => item.sessionId).sort()).toEqual(['sess-a', 'sess-b'])
    expect(raw.every((item) => item.projectId === undefined)).toBe(true)
  })

  it('混合消息里每条候选独立决定作用域', () => {
    const { store, path } = newStore()
    // 单条消息最多 2 条候选（既有产品限制），因此分两条消息构造三种作用域并存。
    recordInferredMemories(store, '记住：所有项目默认使用中文\n记住：仅当前仓库使用 Bun', VIEWER_A)
    recordInferredMemories(store, '记住：仅本会话使用英文', VIEWER_A)
    const raw = readRaw(path)
    expect(raw).toHaveLength(3)
    const global = raw.find((item) => item.text === '所有项目默认使用中文')
    const project = raw.find((item) => item.text === '仅当前仓库使用 Bun')
    const session = raw.find((item) => item.text === '仅本会话使用英文')
    expect(global?.projectId).toBeUndefined()
    expect(global?.sessionId).toBeUndefined()
    expect(project?.projectId).toBe('A')
    expect(project?.sessionId).toBeUndefined()
    expect(session?.sessionId).toBe('sess-a')
    expect(session?.projectId).toBeUndefined()

    // 项目 B 只看到全局规则
    expect(texts(visibleMemories(store.all(), VIEWER_B))).toEqual(['所有项目默认使用中文'])
    expect(promptFor(store, VIEWER_B)).not.toContain('仅当前仓库使用 Bun')
    expect(promptFor(store, VIEWER_B)).not.toContain('仅本会话使用英文')
    // 同项目其他会话：看到全局与项目，看不到会话级
    expect(texts(visibleMemories(store.all(), OTHER_SESSION_SAME_PROJECT))).toEqual([
      '所有项目默认使用中文',
      '仅当前仓库使用 Bun',
    ])
  })

  it('普通偏好表达不会通过自动推断修改用户手动创建的全局记忆', () => {
    const { store, path } = newStore()
    const manual = store.add({ text: '所有项目默认使用 Bun', source: 'user' })
    recordInferredMemories(store, '记住：仅当前仓库使用 Bun', VIEWER_A)
    recordInferredMemories(store, '不对，当前仓库改成 pnpm，不再用 Bun', VIEWER_A)
    const raw = readRaw(path)
    const global = raw.find((item) => item.id === manual.id)
    expect(global).toMatchObject({ text: '所有项目默认使用 Bun', source: 'user', confidence: 1, version: 1 })
    expect(global?.projectId).toBeUndefined()
    expect(texts(visibleMemories(store.all(), VIEWER_B))).toEqual(['所有项目默认使用 Bun'])
    // 项目 A 有自己的项目级覆盖
    expect(raw.find((item) => item.projectId === 'A')?.text).toBe('当前仓库 使用 pnpm')
  })

  it('重启后作用域保持正确（重新加载存储）', () => {
    const { store, path } = newStore()
    recordInferredMemories(store, '记住：所有项目默认使用中文\n记住：仅当前仓库使用 Bun', VIEWER_A)
    recordInferredMemories(store, '记住：仅本会话使用英文', VIEWER_A)
    const reloaded = new MemoryStore(path)
    expect(texts(visibleMemories(reloaded.all(), VIEWER_B))).toEqual(['所有项目默认使用中文'])
    expect(promptFor(reloaded, VIEWER_A)).toContain('仅当前仓库使用 Bun')
    expect(promptFor(reloaded, VIEWER_A)).toContain('仅本会话使用英文')
    expect(promptFor(reloaded, OTHER_SESSION_SAME_PROJECT)).not.toContain('仅本会话使用英文')
  })

  it('模型记忆工具写入范围只由可信会话绑定决定，不因文本提到其他项目而扩大', () => {
    expect(resolveToolWriteScope(VIEWER_A)).toEqual({ kind: 'project', projectId: 'A' })
    expect(resolveToolWriteScope({ sessionId: 'chat-1' })).toEqual({ kind: 'session', sessionId: 'chat-1' })
    expect(resolveToolWriteScope({})).toBeNull()
    // 任何文本都不会让工具写入全局或别的项目
    expect(resolveInferenceScope('记住：项目 B 使用 pnpm', VIEWER_A)).toEqual({
      kind: 'project',
      projectId: 'A',
    })
  })
})
