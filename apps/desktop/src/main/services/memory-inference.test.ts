import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore } from './memory-store'
import { recordInferredMemories } from './memory-inference'
import { viewerOfSession, visibleMemories } from './memory-scope'
import { buildSystemPreamble } from './prompt-context'

let tempDir: string | null = null

function createStore(): { store: MemoryStore; path: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-infer-'))
  const path = join(tempDir, 'memory.json')
  return { store: new MemoryStore(path), path }
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

const VIEWER_A = { sessionId: 'sess-a', projectId: 'A' }
const VIEWER_B = { sessionId: 'sess-b', projectId: 'B' }

function promptFor(store: MemoryStore, viewer: { sessionId: string; projectId?: string }): string {
  return buildSystemPreamble({ memory: visibleMemories(store.all(), viewer) })
}

describe('recordInferredMemories — hot path regression', () => {
  it('项目 A 说只用 Bun，项目 B 的候选记忆与提示词里都看不到', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)

    const [entry] = store.all()
    expect(entry).toMatchObject({ text: '仅项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    expect(entry?.legacyInferred).toBeFalsy()

    // 项目 B 的候选上下文筛选层
    expect(visibleMemories(store.all(), VIEWER_B)).toEqual([])
    // 实际发送给模型的系统提示词
    expect(promptFor(store, VIEWER_A)).toContain('仅项目 A 使用 Bun')
    expect(promptFor(store, VIEWER_B)).not.toContain('仅项目 A 使用 Bun')
  })

  it('项目 A 与项目 B 使用相反规则，互不污染', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    recordInferredMemories(store, '记住：仅项目 B 使用 pnpm', VIEWER_B)

    const promptA = promptFor(store, VIEWER_A)
    const promptB = promptFor(store, VIEWER_B)
    expect(promptA).toContain('仅项目 A 使用 Bun')
    expect(promptA).not.toContain('仅项目 B 使用 pnpm')
    expect(promptB).toContain('仅项目 B 使用 pnpm')
    expect(promptB).not.toContain('仅项目 A 使用 Bun')
    expect(store.all().map((entry) => entry.projectId).sort()).toEqual(['A', 'B'])
  })

  it('两个项目存在完全相同文本的记忆时分别独立保存（去重不跨作用域）', () => {
    const { store } = createStore()
    const a = recordInferredMemories(store, '记住：提交前必须跑全量测试', VIEWER_A)
    const b = recordInferredMemories(store, '记住：提交前必须跑全量测试', VIEWER_B)

    expect(a.added).toHaveLength(1)
    expect(b.added).toHaveLength(1)
    expect(store.all()).toHaveLength(2)
    expect(store.all().map((entry) => entry.projectId).sort()).toEqual(['A', 'B'])
  })

  it('同一项目内重复说同一句不会重复写入', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    const again = recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    expect(again.added).toEqual([])
    expect(store.all()).toHaveLength(1)
  })

  it('全局已有的同文规则不会在项目里重复建一条；其他项目的同文条目仍不阻止', () => {
    const { store } = createStore()
    // 全局已有跨项目偏好
    store.add({ text: '提交前必须跑全量测试', source: 'user' })
    // 项目 A 说同一句：已生效的全局规则会被同时注入，不再新建重复条目
    const a = recordInferredMemories(store, '记住：提交前必须跑全量测试', VIEWER_A)
    expect(a.added).toEqual([])
    expect(store.all()).toHaveLength(1)

    // 项目 A 自己的项目级同文条目，不影响项目 B 保存自己的规则
    const scoped = recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    expect(scoped.added).toHaveLength(1)
    const b = recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_B)
    expect(b.added).toHaveLength(1)
  })

  it('明确跨项目偏好在多个项目里都可用', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：所有项目都统一用中文回复', VIEWER_A)

    const [entry] = store.all()
    expect(entry).toMatchObject({ text: '所有项目都统一用中文回复', source: 'inferred' })
    expect(entry?.projectId).toBeUndefined()
    expect(entry?.sessionId).toBeUndefined()
    expect(promptFor(store, VIEWER_A)).toContain('所有项目都统一用中文回复')
    expect(promptFor(store, VIEWER_B)).toContain('所有项目都统一用中文回复')
  })

  it('普通 Chat（没有项目绑定）的推断只留在当前会话，其他会话看不到', () => {
    const { store } = createStore()
    const chat = { sessionId: 'chat-1' }
    recordInferredMemories(store, '记住：这次先按草案风格写', chat)

    const [entry] = store.all()
    expect(entry).toMatchObject({ sessionId: 'chat-1' })
    expect(entry?.projectId).toBeUndefined()
    expect(visibleMemories(store.all(), { sessionId: 'chat-1' })).toHaveLength(1)
    expect(visibleMemories(store.all(), { sessionId: 'chat-2' })).toHaveLength(0)
    expect(visibleMemories(store.all(), VIEWER_A)).toHaveLength(0)
  })

  it('项目切换后不残留上一个项目的私有记忆', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    // 用户在同一个应用里切到项目 B 的会话
    const promptB = promptFor(store, { sessionId: 'sess-b', projectId: 'B' })
    expect(promptB).not.toContain('仅项目 A 使用 Bun')
    // 再切回项目 A，规则仍在
    expect(promptFor(store, VIEWER_A)).toContain('仅项目 A 使用 Bun')
  })

  it('重启（重新加载存储）后作用域保持正确', () => {
    const { store, path } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)

    const reloaded = new MemoryStore(path)
    expect(reloaded.all()[0]).toMatchObject({ projectId: 'A', source: 'inferred' })
    expect(promptFor(reloaded, VIEWER_B)).not.toContain('仅项目 A 使用 Bun')
    expect(promptFor(reloaded, VIEWER_A)).toContain('仅项目 A 使用 Bun')
  })

  it('会话删除后对应私有记忆被清理，项目记忆不受影响', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：这里只写草稿', { sessionId: 'chat-1' })
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)

    store.clearSession('chat-1')
    expect(store.all().map((entry) => entry.text)).toEqual(['仅项目 A 使用 Bun'])
  })

  it('提到其他项目名称不等于获得该项目授权', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：项目 B 使用 pnpm', VIEWER_A)
    const [entry] = store.all()
    expect(entry?.projectId).toBe('A')
    expect(promptFor(store, VIEWER_B)).not.toContain('项目 B 使用 pnpm')
  })

  it('通用助手会话不推断（canInferMemory 由调用方判定），会话身份不带项目', () => {
    const general = viewerOfSession({ id: 'g1', mode: 'agent', scope: 'general' })
    expect(general).toEqual({ sessionId: 'g1' })
  })
})

describe('recordInferredMemories — corrections and sensitivity', () => {
  it('用户纠正旧规则后只注入新规则，过期规则不再出现', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)

    const correction = recordInferredMemories(
      store,
      '不对，项目 A 改成 pnpm，不再用 Bun',
      VIEWER_A,
    )
    expect(correction.updated).toHaveLength(1)
    expect(correction.added).toEqual([])

    const prompt = promptFor(store, VIEWER_A)
    expect(prompt).toContain('项目 A 使用 pnpm')
    expect(prompt).not.toContain('使用 Bun')
    expect(store.all()).toHaveLength(1)
  })

  it('项目 A 的规则调整不会影响项目 B', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    recordInferredMemories(store, '记住：仅项目 B 使用 Bun 不适用', VIEWER_B)
    recordInferredMemories(store, '不对，项目 A 改成 pnpm，不再用 Bun', VIEWER_A)

    expect(promptFor(store, VIEWER_B)).toContain('仅项目 B 使用 Bun 不适用')
    expect(promptFor(store, VIEWER_A)).not.toContain('使用 Bun')
  })

  it('自动推断不会无条件覆盖用户手动创建的高可信记忆', () => {
    const { store } = createStore()
    const manual = store.add({ text: '仅项目 A 使用 Bun', source: 'user', projectId: 'A' })
    expect(manual.confidence).toBe(1)

    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    const entries = store.all()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ id: manual.id, source: 'user', confidence: 1, version: 1 })
  })

  it('用户明确否定旧规则时改写被纠正的条目，而不是并存两条', () => {
    const { store } = createStore()
    store.add({ text: '仅项目 A 使用 Bun', source: 'user', projectId: 'A' })
    // 没有新规则顶替：自动推断的低可信旧条目被清理，用户条目保留
    recordInferredMemories(store, '不再使用 Bun', VIEWER_A)
    expect(store.all().map((entry) => entry.text)).toEqual(['仅项目 A 使用 Bun'])
  })

  it('一次性的错误日志不会进入长期记忆', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：TypeError: cannot read property of undefined', VIEWER_A)
    recordInferredMemories(store, '记住：at Object.<anonymous> (/tmp/a.js:3:7)', VIEWER_A)
    expect(store.all()).toEqual([])
  })

  it('合成敏感凭据不会被自动推断为长期记忆', () => {
    const { store } = createStore()
    const samples = [
      '记住：我的 OpenAI key 是 sk-proj-abcdefghijklmnop1234',
      '记住：GitHub token 是 ghp_abcdefghijklmnopqrstuvwx1234',
      '记住：数据库连接是 postgres://app:synthetic-pass@db.internal:5432/app',
      '记住：我密码是 synthetic-password-9',
      'remember my token is Bearer synthetic-token-value-123456',
      '记住：Authorization: Bearer synthetic-token-value-123456',
    ]
    for (const sample of samples) recordInferredMemories(store, sample, VIEWER_A)
    expect(store.all()).toEqual([])
  })
})
