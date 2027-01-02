import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionTaskStore } from './session-task-store'

let tempDir: string | null = null

function makeStore(): { tasks: SessionTaskStore; sessions: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-tasks-'))
  const sessions = join(tempDir, 'sessions')
  return { tasks: new SessionTaskStore(sessions), sessions }
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('SessionTaskStore', () => {
  it('builds a plan with the first step already running', () => {
    const { tasks } = makeStore()
    const items = tasks.plan('s1', ['读代码', '改实现', '跑验证'])

    expect(items.map((item) => item.text)).toEqual(['读代码', '改实现', '跑验证'])
    expect(items.map((item) => item.order)).toEqual([0, 1, 2])
    expect(items.map((item) => item.status)).toEqual(['in_progress', 'pending', 'pending'])
    expect(tasks.progress('s1')).toMatchObject({ total: 3, completed: 0, currentText: '读代码' })
  })

  it('keeps exactly one step in progress when another starts', () => {
    const { tasks } = makeStore()
    const [first, second] = tasks.plan('s1', ['一', '二', '三'])
    if (!first || !second) throw new Error('plan missing items')

    tasks.setStatus('s1', second.id, 'in_progress')

    const items = tasks.list('s1')
    expect(items.filter((item) => item.status === 'in_progress')).toHaveLength(1)
    expect(items.find((item) => item.id === second.id)?.status).toBe('in_progress')
    // The retired step goes back to pending, not to completed.
    expect(items.find((item) => item.id === first.id)?.status).toBe('pending')
  })

  it('counts only completed steps and records the turn they finished in', () => {
    const { tasks } = makeStore()
    const [first, second] = tasks.plan('s1', ['一', '二'])
    if (!first || !second) throw new Error('plan missing items')

    const done = tasks.setStatus('s1', first.id, 'completed', { turnId: 'turn-1' })
    expect(done.completedInTurnId).toBe('turn-1')
    expect(tasks.progress('s1')).toMatchObject({ total: 2, completed: 1 })

    tasks.setStatus('s1', second.id, 'blocked', { blockReason: '缺少权限' })
    const blocked = tasks.list('s1').find((item) => item.id === second.id)
    expect(blocked?.status).toBe('blocked')
    expect(blocked?.blockReason).toBe('缺少权限')
    // Leaving blocked clears the reason so a stale note never lingers.
    tasks.setStatus('s1', second.id, 'pending')
    expect(tasks.list('s1').find((item) => item.id === second.id)?.blockReason).toBeUndefined()
  })

  it('marks user-made corrections so the agent can see them next turn', () => {
    const { tasks } = makeStore()
    const [first] = tasks.plan('s1', ['一', '二'])
    if (!first) throw new Error('plan missing items')

    // 用户通道写入：留下标记，注入时能标明「用户手动标记」。
    const byUser = tasks.setStatus('s1', first.id, 'completed', { editedBy: 'user' })
    expect(byUser.editedBy).toBe('user')

    // Agent 再改同一步：标记消失，避免模型以为用户还在坚持那个状态。
    const byAgent = tasks.setStatus('s1', first.id, 'pending')
    expect(byAgent.editedBy).toBeUndefined()
  })

  it('drops the user marker when a new plan replaces the old one', () => {
    const { tasks } = makeStore()
    const [first] = tasks.plan('s1', ['一'])
    if (!first) throw new Error('plan missing items')
    tasks.setStatus('s1', first.id, 'completed', { editedBy: 'user' })

    const replanned = tasks.plan('s1', ['一', '二'])
    expect(replanned.every((item) => item.editedBy === undefined)).toBe(true)
  })

  it('rolls back only the steps finished in the reverted turn', () => {
    const { tasks } = makeStore()
    const [first, second] = tasks.plan('s1', ['一', '二'])
    if (!first || !second) throw new Error('plan missing items')

    tasks.setStatus('s1', first.id, 'completed', { turnId: 'turn-1' })
    tasks.setStatus('s1', second.id, 'completed', { turnId: 'turn-2' })

    expect(tasks.rollbackTurn('s1', 'turn-1')).toBe(1)
    const items = tasks.list('s1')
    expect(items.find((item) => item.id === first.id)?.status).toBe('pending')
    expect(items.find((item) => item.id === second.id)?.status).toBe('completed')
  })

  it('isolates sessions and survives reload', () => {
    const { tasks, sessions } = makeStore()
    tasks.plan('s1', ['甲'])
    tasks.plan('s2', ['乙', '丙'])

    const reopened = new SessionTaskStore(sessions)
    expect(reopened.list('s1').map((item) => item.text)).toEqual(['甲'])
    expect(reopened.list('s2').map((item) => item.text)).toEqual(['乙', '丙'])
    expect(reopened.progress('s2')).toMatchObject({ total: 2, completed: 0 })
    expect(reopened.list('s3')).toEqual([])
  })

  it('rejects empty plans, unknown ids and directory-escaping session ids', () => {
    const { tasks } = makeStore()
    expect(() => tasks.plan('s1', ['   '])).toThrow('计划至少要有一个步骤')
    expect(() => tasks.setStatus('s1', 'missing', 'completed')).toThrow('任务步骤不存在')
    expect(() => tasks.list('../escape')).toThrow('会话 ID 无效')
  })

  it('clears the plan and reports how many steps were removed', () => {
    const { tasks } = makeStore()
    tasks.plan('s1', ['一', '二'])
    expect(tasks.clear('s1')).toBe(2)
    expect(tasks.progress('s1')).toMatchObject({ total: 0, completed: 0 })
  })

  it('writes a versioned file next to the session', () => {
    const { tasks, sessions } = makeStore()
    tasks.plan('s1', ['一'])
    const raw = JSON.parse(readFileSync(join(sessions, 's1', 'tasks.json'), 'utf8'))
    expect(raw.version).toBe(1)
    expect(raw.items).toHaveLength(1)
    expect(raw.items[0].sessionId).toBe('s1')
  })
})

describe('最终汇报步骤', () => {
  const event = { kind: 'event', type: 'run.finished', sessionId: 's1', runId: 'r1', status: 'done', text: '已完成验证。' } as const

  it('结算前同步更新摘要与持久化进度，支持撤销', () => {
    const { tasks } = makeStore()
    const plan = tasks.plan('s1', ['验证', '输出最终简洁汇报'], event)
    tasks.setStatus('s1', plan[0]!.id, 'completed')
    tasks.setStatus('s1', plan[1]!.id, 'in_progress')
    const bound = tasks.planForRun('s1', 'r1')
    expect(tasks.completeFinalReply(event, bound)).toBe(true)
    expect(bound[1]?.status).toBe('completed')
    expect(tasks.progress('s1').completed).toBe(2)
    expect(tasks.completeFinalReply(event, bound)).toBe(false)
    expect(tasks.rollbackTurn('s1', 'r1')).toBe(1)
  })

  it('保留中断、空答复、其他轮次、未验证工作和复合步骤', () => {
    const { tasks } = makeStore()
    const plan = tasks.plan('s1', ['最终汇报'], event)
    expect(tasks.completeFinalReply({ ...event, status: 'stopped' }, plan)).toBe(false)
    expect(tasks.completeFinalReply({ ...event, text: ' ' }, plan)).toBe(false)
    expect(tasks.completeFinalReply({ ...event, runId: 'other' }, plan)).toBe(false)
    const mixed = tasks.plan('s1', ['运行测试并输出最终汇报'], event)
    expect(tasks.completeFinalReply(event, mixed)).toBe(false)
    const unfinished = tasks.plan('s1', ['验证', '最终汇报'], event)
    tasks.setStatus('s1', unfinished[1]!.id, 'in_progress')
    expect(tasks.completeFinalReply(event, tasks.list('s1'))).toBe(false)
  })
})
