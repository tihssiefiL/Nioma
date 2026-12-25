import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore } from './memory-store'
import { recordInferredMemories } from './memory-inference'
import { canInferMemory, viewerOfSession, visibleMemories } from './memory-scope'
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

// ---------------------------------------------------------------------------
// 第二轮 P0 回归：纠正作用域与多候选作用域
// ---------------------------------------------------------------------------

interface RawMemory {
  id: string
  text: string
  source: string
  confidence: number
  projectId?: string
  sessionId?: string
  legacyInferred?: boolean
  version: number
}

function readRaw(path: string): RawMemory[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { items?: RawMemory[] }
  return parsed.items ?? []
}

function snapshotRaw(path: string): Array<Pick<RawMemory, 'id' | 'text' | 'source' | 'projectId' | 'sessionId' | 'version'>> {
  return readRaw(path)
    .map((item) => ({
      id: item.id,
      text: item.text,
      source: item.source,
      ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
      ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}),
      version: item.version,
    }))
    .sort((a, b) => a.text.localeCompare(b.text))
}

describe('recordInferredMemories — P0-1 纠正只能在可管理的作用域内生效', () => {
  it('项目 A 的纠正不修改用户手动创建的全局记忆，项目 B 继续使用全局规则', () => {
    const { store, path } = createStore()
    const globalBun = store.add({ text: '默认使用 Bun', source: 'user' })

    recordInferredMemories(store, '不对，项目 A 改成 pnpm，不再用 Bun', VIEWER_A)

    // 持久化后的原始条目：全局记忆的 ID、文本、来源、版本都不变。
    const raw = readRaw(path)
    const global = raw.find((item) => item.id === globalBun.id)
    expect(global).toMatchObject({ id: globalBun.id, text: '默认使用 Bun', source: 'user', version: 1 })
    expect(global?.projectId).toBeUndefined()
    expect(global?.sessionId).toBeUndefined()

    // 项目 A 有自己的项目级规则，而不是改写全局那条。
    const projectItem = raw.find((item) => item.projectId === 'A')
    expect(projectItem).toMatchObject({ text: '项目 A 使用 pnpm', source: 'inferred', version: 1 })

    // 项目 B 的可见范围与最终上下文继续只有全局默认。
    expect(visibleMemories(store.all(), VIEWER_B).map((item) => item.text)).toEqual(['默认使用 Bun'])
    const promptB = promptFor(store, VIEWER_B)
    expect(promptB).toContain('默认使用 Bun')
    expect(promptB).not.toContain('pnpm')

    // 项目 A 的上下文里同时看到全局与项目覆盖，优先级写清楚。
    const promptA = promptFor(store, VIEWER_A)
    expect(promptA).toContain('[全局] 默认使用 Bun')
    expect(promptA).toContain('[本项目] 项目 A 使用 pnpm')
    expect(promptA).toContain('范围规则：本会话 > 本项目 > 全局')

    // 重启后作用域与内容保持正确。
    const reloaded = new MemoryStore(path)
    expect(promptFor(reloaded, VIEWER_A)).toContain('[本项目] 项目 A 使用 pnpm')
    expect(promptFor(reloaded, VIEWER_B)).not.toContain('pnpm')
    expect(visibleMemories(reloaded.all(), VIEWER_B).map((item) => item.text)).toEqual(['默认使用 Bun'])
  })

  it('项目 A 的纠正不影响项目 B 的同关键词记忆', () => {
    const { store, path } = createStore()
    store.add({ text: '默认使用 Bun', source: 'user' })
    const bItem = store.add({ text: '项目 B 也使用 Bun 运行测试', source: 'inferred', projectId: 'B' })
    recordInferredMemories(store, '不对，项目 A 改成 pnpm，不再用 Bun', VIEWER_A)

    const bAfter = readRaw(path).find((item) => item.id === bItem.id)
    expect(bAfter).toMatchObject({ id: bItem.id, text: '项目 B 也使用 Bun 运行测试', projectId: 'B', version: 1 })
    expect(promptFor(store, VIEWER_B)).toContain('项目 B 也使用 Bun 运行测试')
  })

  it('会话级纠正不修改全局与项目记忆，只在本会话内保存覆盖', () => {
    const { store, path } = createStore()
    const globalBun = store.add({ text: '默认使用 Bun', source: 'user' })
    const projectBun = store.add({ text: '仅项目 A 使用 Bun', source: 'inferred', projectId: 'A' })

    const chat = { sessionId: 'chat-1' }
    recordInferredMemories(store, '不对，这里改成 pnpm，不再用 Bun', chat)

    const raw = readRaw(path)
    expect(raw.find((item) => item.id === globalBun.id)).toMatchObject({ text: '默认使用 Bun', version: 1 })
    expect(raw.find((item) => item.id === projectBun.id)).toMatchObject({ text: '仅项目 A 使用 Bun', version: 1 })
    const sessionItem = raw.find((item) => item.sessionId === 'chat-1')
    expect(sessionItem).toMatchObject({ source: 'inferred' })
    expect(sessionItem?.projectId).toBeUndefined()
    expect(promptFor(store, VIEWER_A)).toContain('仅项目 A 使用 Bun')
    expect(promptFor(store, VIEWER_B)).not.toContain('pnpm')
  })

  it('自动推断不覆盖用户手动创建的同项目记忆（无纠正语句时）', () => {
    const { store, path } = createStore()
    const manual = store.add({ text: '仅项目 A 使用 Bun', source: 'user', projectId: 'A' })
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun', VIEWER_A)
    const after = readRaw(path)
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ id: manual.id, text: '仅项目 A 使用 Bun', source: 'user', version: 1 })
  })

  it('自动推断不误删用户手动创建的项目记忆', () => {
    const { store, path } = createStore()
    const manual = store.add({ text: '仅项目 A 使用 Bun', source: 'user', projectId: 'A' })
    const inferred = store.add({ text: '项目 A 默认使用 Bun', source: 'inferred', projectId: 'A' })

    // 没有替代规则：只清理同作用域的推断条目，手动条目保留。
    recordInferredMemories(store, '不再使用 Bun', VIEWER_A)
    const after = readRaw(path)
    expect(after.find((item) => item.id === manual.id)).toMatchObject({ text: '仅项目 A 使用 Bun', version: 1 })
    expect(after.find((item) => item.id === inferred.id)).toBeUndefined()
  })

  it('纯否定语句不会删除其他作用域（全局 / 其他项目）的推断条目', () => {
    const { store, path } = createStore()
    const global = store.add({ text: '默认使用 Bun', source: 'inferred' })
    const projectB = store.add({ text: '项目 B 使用 Bun', source: 'inferred', projectId: 'B' })
    recordInferredMemories(store, '不再使用 Bun', VIEWER_A)
    const raw = readRaw(path)
    expect(raw.find((item) => item.id === global.id)).toMatchObject({ text: '默认使用 Bun', version: 1 })
    expect(raw.find((item) => item.id === projectB.id)).toMatchObject({ projectId: 'B', version: 1 })
  })

  it('相同关键词出现在多条不同含义的记忆中时，不凭 includes 误改无关条目', () => {
    const { store, path } = createStore()
    // 同一项目里两条包含 Bun 但含义不同的记忆：一条是包管理器选择，一条只是提及其他工具的用途。
    const pm = store.add({ text: '仅项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const unrelated = store.add({ text: '部署说明里提到 Bun 的版本号', source: 'inferred', projectId: 'A' })

    recordInferredMemories(store, '不对，项目 A 改成 pnpm，不再用 Bun', VIEWER_A)
    const raw = readRaw(path)
    // 无关条目保持原样（不能被顺带改写或删除）。
    expect(raw.find((item) => item.id === unrelated.id)).toMatchObject({
      text: '部署说明里提到 Bun 的版本号',
      version: 1,
    })
    expect(raw.find((item) => item.id === pm.id)?.text).toBe('项目 A 使用 pnpm')
  })

  it('用户只否定一条规则时，不会删除其他条目的记忆', () => {
    const { store, path } = createStore()
    const keep = store.add({ text: '提交前必须跑全量测试', source: 'inferred', projectId: 'A' })
    store.add({ text: '仅项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    recordInferredMemories(store, '不对，项目 A 改用 pnpm，不再用 Bun', VIEWER_A)
    const raw = readRaw(path)
    expect(raw.find((item) => item.id === keep.id)).toMatchObject({ text: '提交前必须跑全量测试', version: 1 })
  })

  it('一条消息里的多条纠正规则分别匹配各自的旧条目', () => {
    const { store, path } = createStore()
    const bun = store.add({ text: '仅项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const jest = store.add({ text: '项目 A 的测试用 Jest 跑', source: 'inferred', projectId: 'A' })

    recordInferredMemories(
      store,
      '不对，项目 A 改成 pnpm，不再用 Bun\n不对，项目 A 的测试改用 vitest，不再用 Jest',
      VIEWER_A,
    )
    const raw = readRaw(path)
    expect(raw.find((item) => item.id === bun.id)?.text).toBe('项目 A 使用 pnpm')
    expect(raw.find((item) => item.id === jest.id)?.text).toBe('项目 A 的测试 使用 vitest')
    expect(raw).toHaveLength(2)
  })

  it('多条旧条目都可能是纠正目标时无法可靠配对，不猜测修改也不删除', () => {
    const { store, path } = createStore()
    const one = store.add({ text: '仅项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const two = store.add({ text: '项目 A 用 Bun 构建', source: 'inferred', projectId: 'A' })
    const result = recordInferredMemories(store, '不对，项目 A 改成 pnpm，不再用 Bun', VIEWER_A)
    const raw = readRaw(path)
    // 无法确定纠正的是哪一条时，保持两条旧条目原样（不删除、不改写）。
    expect(raw.find((item) => item.id === one.id)?.text).toBe('仅项目 A 使用 Bun')
    expect(raw.find((item) => item.id === two.id)?.text).toBe('项目 A 用 Bun 构建')
    expect(raw.find((item) => item.id === one.id)?.version).toBe(1)
    expect(result.ambiguous).toBeGreaterThan(0)
    // 用户的新规则不丢，追加到项目 A。
    expect(raw.find((item) => item.text === '项目 A 使用 pnpm')?.projectId).toBe('A')
  })
})

describe('recordInferredMemories — P0-2 多候选分别判断作用域', () => {
  it('同一条消息里的全局规则与项目规则分别落盘（全局在前）', () => {
    const { store, path } = createStore()
    recordInferredMemories(store, '记住：所有项目使用中文\n记住：仅项目 A 使用 Bun', VIEWER_A)

    const raw = readRaw(path)
    const global = raw.find((item) => item.text === '所有项目使用中文')
    const project = raw.find((item) => item.text === '仅项目 A 使用 Bun')
    expect(global).toBeDefined()
    expect(global?.projectId).toBeUndefined()
    expect(global?.sessionId).toBeUndefined()
    expect(project).toMatchObject({ projectId: 'A' })
    expect(project?.sessionId).toBeUndefined()

    expect(visibleMemories(store.all(), VIEWER_B).map((item) => item.text)).toEqual(['所有项目使用中文'])
    expect(promptFor(store, VIEWER_B)).not.toContain('仅项目 A 使用 Bun')
    expect(promptFor(store, VIEWER_A)).toContain('仅项目 A 使用 Bun')
  })

  it('顺序反转时同样互不污染（项目规则在前、全局规则在后）', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用 Bun\n记住：所有项目使用中文', VIEWER_A)
    expect(visibleMemories(store.all(), VIEWER_B).map((item) => item.text)).toEqual(['所有项目使用中文'])
  })

  it('全局偏好与会话临时要求在普通 Chat 中各自落盘', () => {
    const { store, path } = createStore()
    const chat = { sessionId: 'chat-1' }
    recordInferredMemories(store, '记住：所有项目使用中文\n记住：这次先用草稿风格', chat)
    const raw = readRaw(path)
    expect(raw.find((item) => item.text === '所有项目使用中文')?.sessionId).toBeUndefined()
    expect(raw.find((item) => item.text === '这次先用草稿风格')).toMatchObject({ sessionId: 'chat-1' })
    expect(visibleMemories(store.all(), { sessionId: 'chat-2' }).map((item) => item.text)).toEqual([
      '所有项目使用中文',
    ])
  })

  it('同一消息包含两条项目规则时都归属项目 A', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：提交前必须跑全量测试\n记住：仅项目 A 使用 Bun', VIEWER_A)
    expect(store.all().every((item) => item.projectId === 'A')).toBe(true)
    expect(store.all()).toHaveLength(2)
  })

  it('同一消息包含新增规则与纠正规则', () => {
    const { store, path } = createStore()
    const bun = store.add({ text: '仅项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    recordInferredMemories(store, '记住：提交前必须跑全量测试\n不对，项目 A 改成 pnpm，不再用 Bun', VIEWER_A)
    const raw = readRaw(path)
    expect(raw.find((item) => item.id === bun.id)?.text).toBe('项目 A 使用 pnpm')
    expect(raw.find((item) => item.text === '提交前必须跑全量测试')?.projectId).toBe('A')
  })

  it('同一消息包含两个不同作用域的纠正规则', () => {
    const { store, path } = createStore()
    const globalBun = store.add({ text: '默认使用 Bun', source: 'inferred' })
    const projectPnpm = store.add({ text: '仅项目 A 使用 pnpm', source: 'inferred', projectId: 'A' })
    recordInferredMemories(
      store,
      '不对，所有项目都改成 yarn，不再用 Bun\n不对，项目 A 改成 npm，不再用 pnpm',
      VIEWER_A,
    )
    const raw = readRaw(path)
    const globalAfter = raw.find((item) => item.id === globalBun.id)
    expect(globalAfter?.version).toBe(2)
    expect(globalAfter?.projectId).toBeUndefined()
    expect(globalAfter?.sessionId).toBeUndefined()
    expect(globalAfter?.text).toContain('yarn')
    const projectAfter = raw.find((item) => item.id === projectPnpm.id)
    expect(projectAfter).toMatchObject({ version: 2, projectId: 'A' })
    expect(projectAfter?.text).toContain('npm')
  })

  it('一条消息里混入敏感凭据时，只有安全候选保存', () => {
    const { store, path } = createStore()
    recordInferredMemories(
      store,
      '记住：所有项目使用中文\n记住：我的 OpenAI key 是 sk-proj-abcdefghijklmnop1234',
      VIEWER_A,
    )
    const raw = readRaw(path)
    expect(raw.map((item) => item.text)).toEqual(['所有项目使用中文'])
  })

  it('同一句里敏感信息与其他内容混合时整句丢弃，不把秘密写进记忆', () => {
    const { store } = createStore()
    recordInferredMemories(
      store,
      '记住：项目 A 使用 pnpm，另外我的 key 是 sk-proj-abcdefghijklmnop1234',
      VIEWER_A,
    )
    expect(JSON.stringify(store.all())).not.toContain('sk-proj-abcdefghij')
  })

  it('仅项目 A 使用的回复语言不进入全局记忆（候选文本带项目限定）', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：仅项目 A 使用中文回复', VIEWER_A)
    const [entry] = store.all()
    expect(entry).toMatchObject({ text: '仅项目 A 使用中文回复', projectId: 'A' })
    expect(visibleMemories(store.all(), VIEWER_B)).toEqual([])
  })

  it('仅这个项目使用的回复语言不进入全局记忆', () => {
    const { store, path } = createStore()
    recordInferredMemories(store, '记住：仅这个项目使用中文回复', VIEWER_A)
    const raw = readRaw(path)
    expect(raw).toHaveLength(1)
    expect(raw[0]).toMatchObject({ text: '仅这个项目使用中文回复', projectId: 'A' })
    expect(visibleMemories(store.all(), VIEWER_B)).toEqual([])
  })

  it('项目内「全局安装」等技术术语不被识别为全局记忆意图', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：这个项目不要使用全局安装', VIEWER_A)
    const [entry] = store.all()
    expect(entry).toMatchObject({ projectId: 'A' })
    expect(visibleMemories(store.all(), VIEWER_B)).toEqual([])
  })

  it('包含否定语义的全局关键词（项目 A 不使用所有项目的默认规则）不进入全局', () => {
    const { store } = createStore()
    recordInferredMemories(store, '记住：项目 A 不使用所有项目的默认规则', VIEWER_A)
    const [entry] = store.all()
    expect(entry?.projectId).toBe('A')
    expect(visibleMemories(store.all(), VIEWER_B)).toEqual([])
  })

  it('重启后混合记忆仍按作用域隔离，模型上下文无跨项目污染', () => {
    const { store, path } = createStore()
    recordInferredMemories(store, '记住：所有项目使用中文\n记住：仅项目 A 使用 Bun', VIEWER_A)
    const reloaded = new MemoryStore(path)
    expect(visibleMemories(reloaded.all(), VIEWER_B).map((item) => item.text)).toEqual(['所有项目使用中文'])
    expect(promptFor(reloaded, VIEWER_B)).not.toContain('仅项目 A 使用 Bun')
    expect(promptFor(reloaded, VIEWER_A)).toContain('仅项目 A 使用 Bun')
  })

  it('通用助手会话（general）不自动推断长期记忆', () => {
    const general = viewerOfSession({ id: 'g1', mode: 'agent', scope: 'general' })
    expect(general).toEqual({ sessionId: 'g1' })
    expect(canInferMemory({ mode: 'agent', scope: 'general' })).toBe(false)
    expect(canInferMemory({ mode: 'chat' })).toBe(false)
    expect(canInferMemory({ mode: 'agent', scope: 'project' })).toBe(true)
  })
})
