import { beforeEach, describe, expect, it } from 'vitest'
import { getDefaultStore } from 'jotai'
import { createSessionChat, markLoaded } from '../lib/chat-reducer'
import {
  SESSION_CHAT_SESSION_BUDGET,
  estimateSessionChatWeight,
  pruneSessionChatsOutsideProject,
  evictSessionChat,
  getSessionChat,
  sessionChatEpoch,
  sessionChatsAtom,
  touchSessionChat,
  trimSessionChatCache,
  updateSessionChat,
  updateSessionChatIfCurrent,
} from './chat-atoms'
import { pendingInteractionsAtom } from './interaction-atoms'
import { draftsAtom } from './ui-atoms'
import { messageHeightCache } from '../lib/message-height-cache'
import { applyHistory } from '../lib/chat-reducer'

describe('session chat LRU cache', () => {
  beforeEach(() => {
    getDefaultStore().set(sessionChatsAtom, new Map())
  })

  it('超过上限时淘汰最旧的已完成会话，保留活动、加载中与流式会话', () => {
    for (let i = 0; i < 12; i += 1) {
      updateSessionChat(`s${i}`, (state) => markLoaded({ ...createSessionChat(), ...state }))
    }
    // 把 s1 标记为后台流式输出，不能淘汰
    updateSessionChat('s1', (state) => ({ ...state, status: 'streaming' }))
    const removed = trimSessionChatCache('s11', 5)
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(removed).toBeGreaterThan(0)
    expect(map.size).toBeLessThanOrEqual(5)
    expect(map.has('s11')).toBe(true)
    expect(map.has('s1')).toBe(true)
    // 最近访问的会话优先保留
    expect(map.has('s10')).toBe(true)
    expect(map.has('s0')).toBe(false)
  })

  it('更新会刷新 Map 顺序（最近使用在后）', () => {
    updateSessionChat('a', (state) => markLoaded(state))
    updateSessionChat('b', (state) => markLoaded(state))
    updateSessionChat('c', (state) => markLoaded(state))
    updateSessionChat('a', (state) => ({ ...state, error: '' }))
    expect([...getDefaultStore().get(sessionChatsAtom).keys()]).toEqual(['b', 'c', 'a'])
  })
})

describe('会话缓存淘汰策略（L1–L10）', () => {
  beforeEach(() => {
    getDefaultStore().set(sessionChatsAtom, new Map())
    getDefaultStore().set(pendingInteractionsAtom, [])
    getDefaultStore().set(draftsAtom, {})
  })

  function makeLoaded(id: string, text = '', status: 'idle' | 'done' | 'running' | 'streaming' = 'done') {
    const base = createSessionChat()
    return markLoaded({
      ...base,
      status,
      messages: text
        ? [{ id: `a-${id}`, role: 'assistant' as const, text, status: status === 'streaming' ? 'streaming' : 'done' }]
        : [],
    })
  }

  it('L1 连续访问 50 个会话：缓存保持在数量上限内且最近访问保留', () => {
    for (let i = 0; i < 50; i += 1) {
      updateSessionChat(`s${i}`, () => makeLoaded(`s${i}`, `内容 ${i}`))
      touchSessionChat(`s${i}`)
      trimSessionChatCache(`s${i}`, 5)
    }
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(map.size).toBeLessThanOrEqual(5)
    expect(map.has('s49')).toBe(true)
    expect(map.has('s0')).toBe(false)
  })

  it('L2 不切换前台会话，后台完成 30 个任务后由 trim 收敛并保留活动会话', () => {
    updateSessionChat('active', () => makeLoaded('active', '前台'))
    touchSessionChat('active')
    for (let i = 0; i < 30; i += 1) {
      updateSessionChat(`bg-${i}`, () => makeLoaded(`bg-${i}`, `后台任务 ${i}`))
      trimSessionChatCache('active', 8)
    }
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(map.has('active')).toBe(true)
    expect(map.size).toBeLessThanOrEqual(8)
    expect(map.has('bg-0')).toBe(false)
    expect(map.has('bg-29')).toBe(true)
  })

  it('L3 多 Agent 子会话完成大量子任务：子会话缓存可回收', () => {
    updateSessionChat('parent', () => makeLoaded('parent', '父会话'))
    touchSessionChat('parent')
    for (let i = 0; i < 40; i += 1) {
      updateSessionChat(`child-${i}`, () => makeLoaded(`child-${i}`, `子任务 ${i}`))
    }
    const removed = trimSessionChatCache('parent', 8)
    expect(removed).toBeGreaterThan(0)
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(map.has('parent')).toBe(true)
    expect(map.size).toBeLessThanOrEqual(8)
  })

  it('L4 多个缓存会话同时结束：一次性 trim 能回收多个', () => {
    for (let i = 0; i < 6; i += 1) {
      updateSessionChat(`task-${i}`, () => makeLoaded(`task-${i}`, 'ok', 'running'))
    }
    // 运行中全部受保护
    expect(trimSessionChatCache('active', 2)).toBe(0)
    for (let i = 0; i < 6; i += 1) {
      updateSessionChat(`task-${i}`, (state) => ({ ...state, status: 'done' }))
    }
    const removed = trimSessionChatCache('active', 2)
    expect(removed).toBe(4)
    expect(getDefaultStore().get(sessionChatsAtom).size).toBe(2)
  })

  it('L5 淘汰后重新打开：缓存为空但重新加载历史后内容完整', () => {
    updateSessionChat('gone', () => makeLoaded('gone', '旧内容'))
    trimSessionChatCache(null, 0)
    expect(getSessionChat('gone')).toBeUndefined()
    updateSessionChat('gone', (state) => applyHistory(state, []))
    expect(getSessionChat('gone')?.loaded).toBe(true)
  })

  it('L6 正在等待审批的会话不会被淘汰（即便状态不是 running）', () => {
    for (let i = 0; i < 10; i += 1) {
      updateSessionChat(`s${i}`, () => makeLoaded(`s${i}`, 'idle-ish'))
    }
    getDefaultStore().set(pendingInteractionsAtom, [
      {
        interactionId: 'ia-1',
        kind: 'approval',
        approval: { sessionId: 's0' } as never,
      },
    ])
    trimSessionChatCache('s9', 3)
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(map.has('s0')).toBe(true)
    expect(map.has('s9')).toBe(true)
    expect(map.size).toBeLessThanOrEqual(4)
  })

  it('L7 淘汰不会丢失未保存输入草稿', () => {
    getDefaultStore().set(draftsAtom, { 's0': '还没发出去的草稿内容' })
    updateSessionChat('s0', () => makeLoaded('s0', '历史'))
    trimSessionChatCache(null, 0)
    expect(getSessionChat('s0')).toBeUndefined()
    expect(getDefaultStore().get(draftsAtom).s0).toBe('还没发出去的草稿内容')
  })

  it('L8 删除会话时清理聊天缓存、高度缓存并推进代数', () => {
    updateSessionChat('del', () => makeLoaded('del', 'x'))
    messageHeightCache.set('del', 'v1', 'm1', 120)
    const epoch = sessionChatEpoch('del')
    evictSessionChat('del')
    expect(getSessionChat('del')).toBeUndefined()
    expect(messageHeightCache.get('del', 'v1', 'm1')).toBeUndefined()
    expect(sessionChatEpoch('del')).toBeGreaterThan(epoch)
  })

  it('L9 旧历史请求迟到返回：不会重新污染已淘汰缓存', () => {
    updateSessionChat('late', () => makeLoaded('late', '旧'))
    const epoch = sessionChatEpoch('late')
    evictSessionChat('late')
    const applied = updateSessionChatIfCurrent('late', epoch, (state) => applyHistory(state, []))
    expect(applied).toBe(false)
    expect(getSessionChat('late')).toBeUndefined()
  })

  it('L10 多个大型会话触发体量预算：即使数量未超限也回收超预算会话', () => {
    const big = 'X'.repeat(SESSION_CHAT_SESSION_BUDGET + 1000)
    updateSessionChat('huge', () => makeLoaded('huge', big))
    updateSessionChat('small', () => makeLoaded('small', '小'))
    const removed = trimSessionChatCache('small', 8)
    expect(removed).toBe(1)
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(map.has('huge')).toBe(false)
    expect(map.has('small')).toBe(true)
  })

  it('L8b 关闭/切换项目时释放其他项目的空闲缓存，保留当前项目与运行中会话', () => {
    updateSessionChat('p1-idle', () => makeLoaded('p1-idle', 'a'))
    updateSessionChat('p2-idle', () => makeLoaded('p2-idle', 'b'))
    updateSessionChat('p2-running', () => makeLoaded('p2-running', 'c', 'running'))
    updateSessionChat('global-chat', () => makeLoaded('global-chat', 'd'))
    const projects: Record<string, string> = {
      'p1-idle': 'project-1',
      'p2-idle': 'project-2',
      'p2-running': 'project-2',
      'global-chat': '',
    }
    const removed = pruneSessionChatsOutsideProject('project-1', (id) => projects[id], null)
    expect(removed).toBe(1)
    const map = getDefaultStore().get(sessionChatsAtom)
    expect(map.has('p1-idle')).toBe(true)
    expect(map.has('p2-idle')).toBe(false)
    expect(map.has('p2-running')).toBe(true)
    expect(map.has('global-chat')).toBe(true)
  })

  it('单会话体量估算包含工具输出与 diff', () => {
    const state = createSessionChat()
    state.toolSteps = [{ id: 't', name: 'bash', input: {}, status: 'ok', output: 'y'.repeat(500) }]
    state.changes = [{ path: 'a.ts', added: 1, removed: 0, diff: 'z'.repeat(300) }]
    expect(estimateSessionChatWeight(state)).toBeGreaterThanOrEqual(800)
  })
})
