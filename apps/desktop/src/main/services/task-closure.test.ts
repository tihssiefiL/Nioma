/**
 * 第十八轮 P0/P1：任务计划与最终交付闭环、目标绑定、旧计划隔离、
 * 上下文连续性、提前结束识别、父子交付与阻塞步骤语义。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  resolveTaskResult,
  summarizeTaskPlan,
  type SessionTaskItem,
  type TaskResultInput,
  type TurnOutcomeSummary,
} from '@nioma/protocol'
import { SessionTaskStore } from './session-task-store'
import {
  buildPrematureReminder,
  detectPrematureFinish,
  prematureContinueEnabled,
} from './completion-guard'
import { formatTaskContinuityReminder } from './prompt-context'
import { RunFinishedSettlement, type RunFinishedSettlementDeps } from './run-settlement'

const tempDirs: string[] = []
function makeStore(): { store: SessionTaskStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r18-task-'))
  tempDirs.push(dir)
  return { store: new SessionTaskStore(dir), dir }
}
function item(overrides: Partial<SessionTaskItem>): SessionTaskItem {
  return {
    id: 's1',
    sessionId: 'sess-1',
    text: '步骤',
    status: 'pending',
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}
const okOutcome: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('任务计划与最终交付结果闭环', () => {
  it('E85：计划 8 步只完成 5 步时不能判定完成（resolveTaskResult 唯一口径）', () => {
    const steps = Array.from({ length: 8 }, (_, i) => ({
      text: `步骤 ${i + 1}`,
      status: (i < 5 ? 'completed' : i === 5 ? 'in_progress' : 'pending') as SessionTaskItem['status'],
    }))
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '全部完成了',
      taskPlan: steps,
    })
    expect(result.succeeded).toBe(false)
    expect(result.kind).toBe('plan-incomplete')
    expect(result.taskPlan?.completed).toBe(5)
    expect(result.taskPlan?.open).toBe(3)
    expect(result.reason).toContain('8 步')
    expect(result.reason).toContain('5 步')
  })

  it('仍有 in_progress / pending 步骤（即使模型说完成）仍不是完成', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '已完成',
      taskPlan: [
        { text: 'a', status: 'completed' },
        { text: 'b', status: 'in_progress' },
        { text: 'c', status: 'pending' },
      ],
    })
    expect(result.kind).toBe('plan-incomplete')
    expect(result.succeeded).toBe(false)
    expect(result.taskPlan?.inProgress).toBe(1)
    expect(result.taskPlan?.pending).toBe(1)
  })

  it('只剩 blocked 步骤 → blocked；关键步骤失败但后续步骤成功也不能算完成', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '完成了',
      taskPlan: [
        { text: '改配置', status: 'blocked', blockReason: '等待用户授权' },
        { text: '写测试', status: 'completed' },
        { text: '更新文档', status: 'completed' },
      ],
    })
    expect(result.kind).toBe('blocked')
    expect(result.succeeded).toBe(false)
    expect(result.reason).toContain('受阻')
    expect(result.taskPlan?.blocked).toBe(1)
  })

  it('E88：用户取消/条件变化跳过/不再适用的步骤不永久阻塞任务', () => {
    const partial = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '已完成剩余范围',
      taskPlan: [
        { text: '核心功能', status: 'completed' },
        { text: '可选优化', status: 'cancelled' },
        { text: '旧兼容层', status: 'skipped' },
        { text: '废弃接口', status: 'not_applicable' },
      ],
    })
    expect(partial.succeeded).toBe(true)
    expect(partial.kind).toBe('completed')
    expect(partial.taskPlan?.completed).toBe(1)
    expect(partial.taskPlan?.open).toBe(0)
    expect(partial.taskPlan?.cancelled).toBe(1)
    expect(partial.taskPlan?.skipped).toBe(1)
    expect(partial.taskPlan?.notApplicable).toBe(1)

    const allCancelled = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '已按你的要求取消',
      taskPlan: [
        { text: 'a', status: 'cancelled' },
        { text: 'b', status: 'cancelled' },
      ],
    })
    expect(allCancelled.kind).toBe('cancelled')
    expect(allCancelled.succeeded).toBe(false)
  })

  it('E86：任务计划全部完成但验收失败 → verification-failed', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, verification: 'failed', verificationConfigured: true },
      text: '已完成',
      taskPlan: [
        { text: 'a', status: 'completed' },
        { text: 'b', status: 'completed' },
      ],
    })
    expect(result.kind).toBe('verification-failed')
    expect(result.succeeded).toBe(false)
    expect(result.verified).toBe(false)
    expect(result.taskPlan?.open).toBe(0)
  })

  it('E87：存在未解决工具失败 → 非完成；计划完成也不覆盖', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, unresolvedFailures: 1, unresolvedTools: ['edit'] },
      text: '完成',
      taskPlan: [{ text: 'a', status: 'completed' }],
    })
    expect(result.kind).toBe('unresolved-failures')
    expect(result.succeeded).toBe(false)
  })

  it('E91/E92：普通问答不建计划照常完成；旧计划未绑定本轮时不污染新问题', () => {
    const plain = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '这是解释。' })
    expect(plain.kind).toBe('completed')
    expect(plain.succeeded).toBe(true)
    expect(plain.taskPlan).toBeUndefined()

    const { store } = makeStore()
    store.plan('sess-1', ['旧任务 A', '旧任务 B'], { runId: 'run-old', goal: '旧目标' })
    store.setStatus('sess-1', store.list('sess-1')[0]!.id, 'completed', { runId: 'run-old' })
    // 新独立问题（run-new）没有使用任务计划：绑定到本轮的计划为空。
    expect(store.planForRun('sess-1', 'run-new')).toEqual([])
    const plainNew = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '新问题的回答',
      taskPlan: store.planForRun('sess-1', 'run-new'),
    })
    expect(plainNew.kind).toBe('completed')
    expect(plainNew.succeeded).toBe(true)
    // 回到旧任务（模型访问计划）：计划重新参与判定，仍未完成。
    store.touch('sess-1', 'run-resume')
    const resumed = store.planForRun('sess-1', 'run-resume')
    expect(resumed).toHaveLength(2)
    const resumedResult = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '继续做完了',
      taskPlan: resumed,
    })
    expect(resumedResult.kind).toBe('plan-incomplete')
  })

  it('目标绑定与持久化：goal 随计划保存，重开会话/重启后仍可注入与判定', () => {
    const { store, dir } = makeStore()
    const items = store.plan('sess-1', ['修改两个文件', '跑测试'], {
      runId: 'run-1',
      goal: '实现用户认证并保持现有测试兼容',
    })
    expect(items[0]?.goal).toBe('实现用户认证并保持现有测试兼容')
    expect(items[0]?.originRunId).toBe('run-1')
    const reopened = new SessionTaskStore(dir)
    expect(reopened.list('sess-1')[0]?.goal).toBe('实现用户认证并保持现有测试兼容')
    expect(reopened.planForRun('sess-1', 'run-1')).toHaveLength(2)
    const reminder = formatTaskContinuityReminder(reopened.list('sess-1'))
    expect(reminder).toContain('实现用户认证并保持现有测试兼容')
    expect(reminder).toContain('未完成 2 步')
  })

  it('用户取消步骤可在 store 中持久化并带原因；完成后仍可重开', () => {
    const { store } = makeStore()
    const items = store.plan('sess-1', ['改代码', '可选清理'], { runId: 'run-1', goal: 'g' })
    store.setStatus('sess-1', items[0]!.id, 'completed', { turnId: 'run-1', runId: 'run-1' })
    const cancelled = store.setStatus('sess-1', items[1]!.id, 'cancelled', {
      blockReason: '用户说不需要',
      runId: 'run-1',
    })
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.blockReason).toBe('用户说不需要')
    expect(cancelled.completedInTurnId).toBeUndefined()
    const summary = summarizeTaskPlan(store.list('sess-1'))
    expect(summary?.completed).toBe(1)
    expect(summary?.cancelled).toBe(1)
    expect(summary?.open).toBe(0)
  })

  it('E93/E94：多次压缩后连续性提醒仍包含原始目标与剩余任务（有界，不塞完整历史）', () => {
    const { store } = makeStore()
    const items = store.plan('sess-1', ['读项目', '改文件', '写测试', '跑构建', '更新文档'], {
      runId: 'run-1',
      goal: '创建三个文件、修改两个已有文件并跑通测试',
    })
    store.setStatus('sess-1', items[0]!.id, 'completed', { runId: 'run-1' })
    store.setStatus('sess-1', items[1]!.id, 'completed', { runId: 'run-1' })
    store.setStatus('sess-1', items[2]!.id, 'in_progress', { runId: 'run-1' })
    const reopened = new SessionTaskStore((store as unknown as { sessionsDir: string }).sessionsDir)
    const reminder = formatTaskContinuityReminder(reopened.list('sess-1'))
    expect(reminder).toBeTruthy()
    expect(reminder!.length).toBeLessThan(500)
    expect(reminder).toContain('创建三个文件')
    expect(reminder).toContain('2/5')
    expect(reminder).toContain('写测试')
    expect(reminder).toContain('更新文档')
    // 多次生成保持稳定（重复压缩不改变依据）。
    expect(formatTaskContinuityReminder(reopened.list('sess-1'))).toBe(reminder)
  })

  it('E95：一个步骤阻塞时其余独立步骤仍可完成并记录，最终如实反映部分/阻塞', () => {
    const { store } = makeStore()
    const items = store.plan('sess-1', ['A 读取', 'B 修改文件', 'C 需要授权', 'D 写测试', 'E 更新文档'], {
      runId: 'run-1',
      goal: '完成多步骤任务',
    })
    const byText = (prefix: string) => items.find((entry) => entry.text.startsWith(prefix))!
    for (const prefix of ['A', 'B', 'D', 'E']) {
      store.setStatus('sess-1', byText(prefix).id, 'completed', { runId: 'run-1' })
    }
    store.setStatus('sess-1', byText('C').id, 'blocked', {
      blockReason: '等待用户授权',
      runId: 'run-1',
    })
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '已完成大部分，C 等待授权',
      taskPlan: store.list('sess-1'),
    })
    expect(result.succeeded).toBe(false)
    expect(result.kind).toBe('blocked')
    expect(result.taskPlan?.completed).toBe(4)
    expect(result.taskPlan?.blocked).toBe(1)
    expect(result.reason).toContain('等待用户授权')
  })

  it('E96：子任务未完成/未验证/冲突时父任务不能只凭文本自称完成', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, childUndelivered: 2 },
      text: '子任务都说完成了',
    })
    expect(result.succeeded).toBe(false)
    expect(result.kind).toBe('partial')
    expect(result.reason).toContain('2 个子任务')
    expect(result.childUndelivered).toBe(2)
  })

  it('E97：声明交付但无实际改动/文件证据 → partial，不按文本成功', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '文件已经修改好',
      changes: [],
      deliverables: [{ path: 'src/a.ts', kind: 'file' } as never],
    })
    expect(result.succeeded).toBe(false)
    expect(result.kind).toBe('partial')
    expect(result.unmatchedDeliverables).toBe(1)
  })

  it('E98：多文件任务部分成功（计划未收尾 + 部分交付）', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '完成了一部分',
      changes: [{ path: 'src/a.ts', added: 3, removed: 1 }],
      taskPlan: [
        { text: '改 a.ts', status: 'completed' },
        { text: '改 b.ts', status: 'pending' },
      ],
    })
    expect(result.succeeded).toBe(false)
    expect(result.kind).toBe('plan-incomplete')
    expect(result.taskPlan?.completed).toBe(1)
  })

  it('提前结束检测：只依据结构化证据，普通问答不触发；停止/拒绝不续跑', () => {
    const planSummary = summarizeTaskPlan([
      { text: 'a', status: 'completed' },
      { text: 'b', status: 'pending' },
    ])
    const hit = detectPrematureFinish({ status: 'done', taskPlan: planSummary })
    expect(hit.premature).toBe(true)
    expect(hit.reasons).toContain('plan-steps-remaining')
    expect(hit.reminder).toContain('b')
    expect(hit.reminder!.length).toBeLessThan(600)

    expect(detectPrematureFinish({ status: 'done' }).premature).toBe(false)
    expect(detectPrematureFinish({ status: 'stopped', taskPlan: planSummary }).premature).toBe(false)
    expect(detectPrematureFinish({ status: 'done', taskPlan: planSummary, stoppedByUser: true }).premature).toBe(false)
    expect(detectPrematureFinish({ status: 'done', taskPlan: planSummary, permissionDenied: true }).premature).toBe(false)
    expect(
      detectPrematureFinish({
        status: 'done',
        outcome: { unresolvedFailures: 1, verification: 'not-run', verificationConfigured: true },
      }).reasons,
    ).toEqual(['unresolved-tool-failures', 'verification-not-run'])
    expect(detectPrematureFinish({ status: 'done', childUndelivered: 1, awaitingUser: 1 }).reasons).toEqual([
      'child-undelivered',
      'awaiting-user',
    ])
    // 默认受控关闭；只有隔离测试开关显式开启。
    expect(prematureContinueEnabled({})).toBe(false)
    expect(prematureContinueEnabled({ NIOMA_R18_PREMATURE_CONTINUE: '1' })).toBe(true)
    expect(buildPrematureReminder(['verification-not-run'])).toContain('自动验收尚未执行')
  })
})

describe('结算与任务计划闭环（真实 RunFinishedSettlement + SessionTaskStore）', () => {
  function settlementFor(store: SessionTaskStore) {
    const observed: { resultKind?: string; queueStatus?: string } = {}
    const runSessions = new Map<string, string>()
    const deps: RunFinishedSettlementDeps = {
      runSessions,
      runUsageMeta: new Map(),
      interactions: { cancelRun: () => undefined },
      sessionDirGrants: { cancelRun: () => undefined },
      memoryTurnScopes: { expireRun: () => undefined },
      delegation: {
        takeChildRunMeta: () => null,
        handleRunFinished: () => undefined,
        consumeBatch: () => null,
      },
      buildBatchSummary: () => undefined,
      summarizeUsage: () => ({ available: false, incomplete: true }),
      scheduler: {
        settle: (_runId, _ok, _note, _text, details) => {
          observed.resultKind = details?.result?.kind
          return true
        },
      },
      worker: { settleRun: () => undefined },
      recordUsage: () => true,
      projectStore: {
        getSession: (id) => ({ id, projectId: 'p1', mode: 'agent', channelId: 'c1', modelId: 'm1' }),
      },
      sessionLog: { appendTurnEnd: () => undefined },
      turnQueue: {
        onRunFinished: (_sid, status) => {
          observed.queueStatus = status
        },
      },
      lastRemoteRuns: new Map(),
      resolveTaskResult,
      resolveTaskPlan: (sessionId, runId) => store.planForRun(sessionId, runId),
    }
    const settlement = new RunFinishedSettlement(deps)
    return { settlement, observed, runSessions }
  }

  function finish(runId: string) {
    return {
      kind: 'event' as const,
      type: 'run.finished' as const,
      runId,
      sessionId: 'sess-1',
      status: 'done' as const,
      text: '完成了',
      startedAt: 1,
      finishedAt: 2,
      outcome: {
        toolFailureCount: 0,
        unresolvedFailures: 0,
        unresolvedTools: [],
        unresolvedDetails: [],
        verification: 'not-run' as const,
      },
      changes: [],
      steps: [],
    }
  }

  it('任务计划未完成时结算结果不是完成，队列也不会按 done 放行', () => {
    const { store } = makeStore()
    const items = store.plan(
      'sess-1',
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      { runId: 'run-1', goal: '八步任务' },
    )
    for (let i = 0; i < 5; i += 1) {
      store.setStatus('sess-1', items[i]!.id, 'completed', { runId: 'run-1', turnId: 'run-1' })
    }
    store.setStatus('sess-1', items[5]!.id, 'blocked', {
      blockReason: '等待授权',
      runId: 'run-1',
    })
    const { settlement, observed, runSessions } = settlementFor(store)
    runSessions.set('run-1', 'sess-1')
    const result = settlement.handle(finish('run-1'))
    expect(result.status).toBe('settled')
    expect(observed.resultKind).toBe('plan-incomplete')
    expect(observed.queueStatus).toBe('plan-incomplete')
  })

  it('旧计划不绑定到新的独立问题：新问题正常完成', () => {
    const { store } = makeStore()
    const items = store.plan('sess-1', ['旧1', '旧2'], { runId: 'run-old', goal: '旧目标' })
    store.setStatus('sess-1', items[0]!.id, 'completed', { runId: 'run-old' })
    const { settlement, observed, runSessions } = settlementFor(store)
    runSessions.set('run-new', 'sess-1')
    const result = settlement.handle(finish('run-new'))
    expect(result.status).toBe('settled')
    expect(observed.resultKind).toBe('completed')
    expect(observed.queueStatus).toBe('done')
  })
})
