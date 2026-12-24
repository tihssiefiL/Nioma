import { describe, expect, it } from 'vitest'
import { remoteSessionVisibility, remoteToolsLockedReason } from './remote-session-scope'

const projects = new Set(['p1'])

describe('remote session visibility', () => {
  it('shows ordinary project sessions bound to an existing project', () => {
    expect(remoteSessionVisibility({ id: 's1', projectId: 'p1', mode: 'agent' }, projects)).toBe('project')
    expect(remoteSessionVisibility({ id: 's1', projectId: 'p1', mode: 'agent', scope: 'project' }, projects)).toBe(
      'project',
    )
  })

  it('shows general sessions (new general agent, old pure chat) only without a project', () => {
    expect(remoteSessionVisibility({ id: 'g1', projectId: '', mode: 'agent', scope: 'general' }, projects)).toBe(
      'general',
    )
    expect(remoteSessionVisibility({ id: 'g2', projectId: '', mode: 'chat' }, projects)).toBe('general')
  })

  it('keeps analysis flows, restricted and delegated child sessions hidden', () => {
    expect(
      remoteSessionVisibility({ id: 'a', projectId: 'p1', mode: 'agent', flow: 'analysis' }, projects),
    ).toBeNull()
    expect(
      remoteSessionVisibility({ id: 'c1', projectId: 'p1', mode: 'agent', childWriteScope: 'readonly' }, projects),
    ).toBeNull()
    expect(
      remoteSessionVisibility({ id: 'c2', projectId: 'p1', mode: 'agent', origin: 'child' }, projects),
    ).toBeNull()
  })

  it('rejects contradictory combinations instead of guessing from an empty project id', () => {
    // 空 projectId 本身不能证明是 general
    expect(remoteSessionVisibility({ id: 'x', projectId: '', mode: 'agent' }, projects)).toBeNull()
    expect(remoteSessionVisibility({ id: 'x', projectId: '', mode: 'agent', scope: 'project' }, projects)).toBeNull()
    // 有项目的 general 记录是矛盾组合
    expect(remoteSessionVisibility({ id: 'x', projectId: 'p1', mode: 'agent', scope: 'general' }, projects)).toBeNull()
    // 项目已删除或未知
    expect(remoteSessionVisibility({ id: 'x', projectId: 'p9', mode: 'agent' }, projects)).toBeNull()
    // 纯对话不绑项目
    expect(remoteSessionVisibility({ id: 'x', projectId: 'p1', mode: 'chat' }, projects)).toBeNull()
  })

  it('derives the tools lock reason from running, pending and queued state', () => {
    expect(remoteToolsLockedReason({ running: true, pendingInteraction: false })).toBe('running')
    expect(remoteToolsLockedReason({ running: true, pendingInteraction: true })).toBe('running')
    expect(remoteToolsLockedReason({ running: false, pendingInteraction: true })).toBe('pending')
    // 队列里还有未发出的消息（含暂停的队列）同样锁定工具开关
    expect(remoteToolsLockedReason({ running: false, pendingInteraction: false, queued: true })).toBe('queued')
    expect(remoteToolsLockedReason({ running: false, pendingInteraction: true, queued: true })).toBe('pending')
    expect(remoteToolsLockedReason({ running: true, pendingInteraction: false, queued: true })).toBe('running')
    expect(remoteToolsLockedReason({ running: false, pendingInteraction: false, queued: false })).toBeUndefined()
  })
})
