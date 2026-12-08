import { describe, expect, it } from 'vitest'
import type { SessionInfo } from '@nioma/protocol'
import type { SessionIndicatorStatus } from './session-status'
import { deriveProjectIndicators, mergeProjectIndicators } from './project-status'

function session(patch: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    projectId: 'p1',
    mode: 'agent',
    title: patch.id,
    channelId: 'ch',
    modelId: 'm',
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  }
}

describe('deriveProjectIndicators', () => {
  it('空闲项目不出现在结果里，侧栏保持安静', () => {
    const map = deriveProjectIndicators([session({ id: 's1' })], new Map())
    expect(map.size).toBe(0)
  })

  it('取项目内最高优先级：blocked > running > failed > completed', () => {
    const sessions = [
      session({ id: 'a', projectId: 'p1' }),
      session({ id: 'b', projectId: 'p1' }),
      session({ id: 'c', projectId: 'p1' }),
      session({ id: 'd', projectId: 'p2' }),
    ]
    const indicators = new Map<string, SessionIndicatorStatus>([
      ['a', 'completed'],
      ['b', 'running'],
      ['c', 'blocked'],
      ['d', 'failed'],
    ])
    const map = deriveProjectIndicators(sessions, indicators)
    expect(map.get('p1')).toEqual({ status: 'blocked', blockedCount: 1 })
    expect(map.get('p2')).toEqual({ status: 'failed', blockedCount: 0 })
  })

  it('待回复计数：多个会话卡住时逐一累加，与遍历顺序无关', () => {
    const sessions = [
      session({ id: 'a' }),
      session({ id: 'b' }),
      session({ id: 'c' }),
    ]
    const indicators = new Map<string, SessionIndicatorStatus>([
      ['a', 'blocked'],
      ['b', 'running'],
      ['c', 'blocked'],
    ])
    expect(deriveProjectIndicators(sessions, indicators).get('p1')).toEqual({
      status: 'blocked',
      blockedCount: 2,
    })
    const reversed = deriveProjectIndicators([...sessions].reverse(), indicators)
    expect(reversed.get('p1')).toEqual({ status: 'blocked', blockedCount: 2 })
  })

  it('running 压过 failed 与 completed，failed 压过 completed', () => {
    const sessions = [session({ id: 'a' }), session({ id: 'b' }), session({ id: 'c' })]
    const map = deriveProjectIndicators(
      sessions,
      new Map<string, SessionIndicatorStatus>([
        ['a', 'completed'],
        ['b', 'failed'],
        ['c', 'running'],
      ]),
    )
    expect(map.get('p1')?.status).toBe('running')
    const withoutRunning = deriveProjectIndicators(
      sessions,
      new Map<string, SessionIndicatorStatus>([
        ['a', 'completed'],
        ['b', 'failed'],
      ]),
    )
    expect(withoutRunning.get('p1')?.status).toBe('failed')
  })

  it('chat 会话与空 projectId 不参与聚合', () => {
    const sessions = [
      session({ id: 'chat', mode: 'chat', projectId: '' }),
      session({ id: 'no-project', projectId: '' }),
    ]
    const indicators = new Map<string, SessionIndicatorStatus>([
      ['chat', 'blocked'],
      ['no-project', 'running'],
    ])
    expect(deriveProjectIndicators(sessions, indicators).size).toBe(0)
  })

  it('归档会话照样计入：归档只是收起行，不会停掉运行或回答提问', () => {
    const sessions = [session({ id: 'archived', archived: true }), session({ id: 'live' })]
    const indicators = new Map<string, SessionIndicatorStatus>([
      ['archived', 'blocked'],
      ['live', 'running'],
    ])
    expect(deriveProjectIndicators(sessions, indicators).get('p1')).toEqual({
      status: 'blocked',
      blockedCount: 1,
    })
  })
})

describe('mergeProjectIndicators', () => {
  it('空集合返回 undefined，组头不画状态点', () => {
    expect(mergeProjectIndicators([])).toBeUndefined()
  })

  it('取最高优先级，并把同为 blocked 的项目计数相加', () => {
    const merged = mergeProjectIndicators([
      { status: 'running', blockedCount: 0 },
      { status: 'blocked', blockedCount: 1 },
      { status: 'blocked', blockedCount: 2 },
    ])
    expect(merged).toEqual({ status: 'blocked', blockedCount: 3 })
  })

  it('非 blocked 项目之间合并只比优先级', () => {
    expect(
      mergeProjectIndicators([
        { status: 'completed', blockedCount: 0 },
        { status: 'failed', blockedCount: 0 },
      ]),
    ).toEqual({ status: 'failed', blockedCount: 0 })
  })
})