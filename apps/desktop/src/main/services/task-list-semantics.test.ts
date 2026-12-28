/**
 * 第十九轮 P0：区分「查看旧计划」与「接管旧任务」。
 *
 * 直接通过真实 task_list / task_plan / task_set_status 工具实现 + SessionTaskStore +
 * resolveTaskResult 走完 8 步场景（不依赖中文关键词匹配）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from 'typebox'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveTaskResult, type TurnOutcomeSummary } from '@nioma/protocol'
import { createTaskTools } from './task-tools'
import { SessionTaskStore } from './session-task-store'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const okOutcome: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}

type Executable = {
  execute: (
    id: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown>; isError?: boolean }>
}

function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r19-tasklist-'))
  tempDirs.push(dir)
  const store = new SessionTaskStore(dir)
  const sessionId = 'sess-1'
  let currentRunId = 'run-1'
  let currentGoal = '实现登录并补测试'

  const tools = createTaskTools(pi, typebox, {
    call: (async (method: string, payload: Record<string, unknown>) => {
      if (method === 'taskList') {
        return {
          items: store.listForRun(
            sessionId,
            currentRunId,
            payload.mode === 'resume' ? 'resume' : 'view',
          ),
        }
      }
      if (method === 'taskPlan') {
        return {
          items: store.plan(sessionId, payload.steps as string[], {
            runId: currentRunId,
            goal: currentGoal,
          }),
        }
      }
      if (method === 'taskSetStatus') {
        const item = store.setStatus(sessionId, payload.id as string, payload.status as never, {
          ...(payload.blockReason ? { blockReason: payload.blockReason as string } : {}),
          runId: currentRunId,
          turnId: currentRunId,
        })
        return { item, items: store.list(sessionId) }
      }
      if (method === 'taskClear') {
        return { removed: store.clear(sessionId) }
      }
      throw new Error(`unexpected method ${method}`)
    }) as never,
  })
  const byName = new Map(tools.map((tool) => [tool.name, tool as unknown as Executable]))
  const call = async (name: string, params: Record<string, unknown> = {}) => {
    const tool = byName.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.execute(`call-${name}`, params)
  }
  return {
    store,
    sessionId,
    call,
    setRun: (runId: string, goal?: string) => {
      currentRunId = runId
      if (goal) currentGoal = goal
    },
  }
}

describe('任务计划查看 vs 接管语义', () => {
  it('8 步完整场景：查看进度不接管，显式继续后恢复关联并正确结算', async () => {
    const h = makeHarness()

    // 1. 创建未完成的计划（run-1）
    const created = await h.call('task_plan', { steps: ['实现登录', '补充测试'] })
    expect(created.isError).not.toBe(true)
    expect(h.store.list(h.sessionId)).toHaveLength(2)
    expect(h.store.planForRun(h.sessionId, 'run-1')).toHaveLength(2)

    // 2–3. 后续用户询问当前进度（run-2），Agent 调用 task_list 只读查看
    h.setRun('run-2', '现在做到哪一步了？')
    const viewed = await h.call('task_list')
    expect(viewed.isError).not.toBe(true)
    expect(viewed.content[0]?.text).toContain('本会话步骤进度 0/2')
    expect(viewed.content[0]?.text).toContain('未接管旧计划')

    // 4. 正确回答进度问题：旧计划仍然未完成，但本轮独立问答不应绑定旧计划
    expect(h.store.list(h.sessionId).filter((i) => i.status === 'completed')).toHaveLength(0)
    expect(h.store.planForRun(h.sessionId, 'run-2')).toEqual([])
    const progressResult = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '目前完成 0/2：实现登录进行中，补充测试尚未开始。',
      taskPlan: h.store.planForRun(h.sessionId, 'run-2'),
    })

    // 5. 当前问答不因旧计划未完成被误判失败
    expect(progressResult.kind).toBe('completed')
    expect(progressResult.succeeded).toBe(true)
    expect(progressResult.taskPlan).toBeUndefined()

    // 6–7. 用户随后明确继续旧任务（run-3）：显式 resume 恢复计划关联
    h.setRun('run-3', '继续之前的登录任务')
    const resumed = await h.call('task_list', { mode: 'resume' })
    expect(resumed.content[0]?.text).toContain('已接管旧计划')
    const bound = h.store.planForRun(h.sessionId, 'run-3')
    expect(bound).toHaveLength(2)
    const ids = bound.map((item) => item.id)

    // 8. 完成剩余步骤后结果正确
    await h.call('task_set_status', { id: ids[0], status: 'completed' })
    const midway = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '已完成第一步',
      taskPlan: h.store.planForRun(h.sessionId, 'run-3'),
    })
    expect(midway.kind).toBe('plan-incomplete')
    expect(midway.succeeded).toBe(false)

    await h.call('task_set_status', { id: ids[1], status: 'completed' })
    const final = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '登录与测试均已完成并验证通过',
      taskPlan: h.store.planForRun(h.sessionId, 'run-3'),
    })
    expect(final.kind).toBe('completed')
    expect(final.succeeded).toBe(true)
    expect(final.taskPlan?.completed).toBe(2)
  })

  it('task_set_status 更新旧计划也会恢复绑定（不依赖 task_list resume）', async () => {
    const h = makeHarness()
    await h.call('task_plan', { steps: ['a', 'b'] })
    const ids = h.store.list(h.sessionId).map((item) => item.id)
    h.setRun('run-2')
    expect(h.store.planForRun(h.sessionId, 'run-2')).toEqual([])
    await h.call('task_set_status', { id: ids[0]!, status: 'completed' })
    expect(h.store.planForRun(h.sessionId, 'run-2')).toHaveLength(2)
  })

  it('只读 taskList 不更新 lastAccessedRunId，落盘后重开仍是旧运行归属', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-r19-tasklist-persist-'))
    tempDirs.push(dir)
    const store = new SessionTaskStore(dir)
    store.plan('sess-1', ['a', 'b'], { runId: 'run-1', goal: '旧目标' })
    const before = store.list('sess-1')[0]!.lastAccessedRunId
    expect(before).toBe('run-1')
    store.listForRun('sess-1', 'run-2', 'view')
    expect(store.list('sess-1')[0]!.lastAccessedRunId).toBe('run-1')
    expect(store.planForRun('sess-1', 'run-2')).toEqual([])
    const reopened = new SessionTaskStore(dir)
    expect(reopened.planForRun('sess-1', 'run-2')).toEqual([])
    expect(reopened.planForRun('sess-1', 'run-1')).toHaveLength(2)
  })
})
