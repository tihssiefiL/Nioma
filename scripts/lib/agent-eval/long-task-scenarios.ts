/**
 * 第十八轮 E81–E100：长任务规划、执行持续性、结算队列与最终交付闭环评测。
 *
 * 全部为 product-mechanism（真实产品模块 + 确定性断言），不使用真实模型；
 * 每个场景以结构化证据判定，不以模型自述为唯一依据。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveTaskResult,
  summarizeTaskPlan,
  type RuntimeEvent,
  type SessionTaskItem,
  type TurnOutcomeSummary,
} from '@nioma/protocol'
import { RunFinishedSettlement, type RunFinishedSettlementDeps } from '../../../apps/desktop/src/main/services/run-settlement'
import { TurnQueueService } from '../../../apps/desktop/src/main/services/turn-queue'
import { SessionTaskStore } from '../../../apps/desktop/src/main/services/session-task-store'
import { detectPrematureFinish } from '../../../apps/desktop/src/main/services/completion-guard'
import { formatTaskContinuityReminder } from '../../../apps/desktop/src/main/services/prompt-context'

export interface LongTaskScenarioResult {
  id: string
  title: string
  category: 'product-mechanism'
  status: 'passed' | 'failed'
  checks: Array<{ id: string; passed: boolean; detail: string }>
  notes: string[]
}

const tempDirs: string[] = []
function cleanup(): void {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
}
function makeStore(): SessionTaskStore {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r18-eval-'))
  tempDirs.push(dir)
  return new SessionTaskStore(dir)
}
const okOutcome: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}
type RunFinishedEvent = Extract<RuntimeEvent, { type: 'run.finished' }>
function runEvent(overrides: Partial<RunFinishedEvent> = {}): RunFinishedEvent {
  return {
    kind: 'event',
    type: 'run.finished',
    runId: 'run-1',
    sessionId: 'sess-1',
    status: 'done',
    text: '完成',
    startedAt: 1,
    finishedAt: 2,
    outcome: okOutcome,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
    changes: [],
    steps: [],
    ...overrides,
  }
}

interface QueueHarness {
  queue: TurnQueueService
  settlement: RunFinishedSettlement
  runSessions: Map<string, string>
  sent: Array<{ sessionId: string; text: string }>
  active: Set<string>
  sessionLogFails: (turnId: string, attempt: number) => boolean
}
function makeQueueHarness(sessionIds = ['sess-1']): QueueHarness {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r18-eval-q-'))
  tempDirs.push(dir)
  const sent: Array<{ sessionId: string; text: string }> = []
  const active = new Set<string>()
  const runSessions = new Map<string, string>()
  const runUsageMeta = new Map<string, { source: 'user' }>()
  let settlement: RunFinishedSettlement | undefined
  const queue = new TurnQueueService({
    file: join(dir, 'turn-queues.json'),
    isRunning: (id) => active.has(id),
    sessionExists: (id) => sessionIds.includes(id),
    settlementState: (id) => settlement?.sessionSettlementState(id) ?? 'idle',
    send: async (sessionId, text) => {
      sent.push({ sessionId, text })
      active.add(sessionId)
    },
  })
  queue.onRunFinished('sess-1', 'done')
  const failAttempts = new Map<string, number>()
  let sessionLogFails = (turnId: string, attempt: number) => turnId === 'run-1' && attempt === 1
  const deps: RunFinishedSettlementDeps = {
    runSessions,
    runUsageMeta,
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
    scheduler: { settle: () => true },
    worker: { settleRun: () => undefined },
    recordUsage: () => true,
    projectStore: {
      getSession: (id) => ({ id, projectId: 'p', mode: 'agent', channelId: 'c', modelId: 'm' }),
    },
    sessionLog: {
      appendTurnEnd: (_sid, turn) => {
        const attempt = (failAttempts.get(turn.id) ?? 0) + 1
        failAttempts.set(turn.id, attempt)
        if (sessionLogFails(turn.id, attempt)) throw new Error('log failed')
      },
    },
    turnQueue: {
      onRunFinished: (sid, status, opts) => queue.onRunFinished(sid, status, opts),
      captureReleaseToken: (sid) => queue.captureReleaseToken(sid),
      notifySettled: (sid) => queue.notifySettled(sid),
    },
    lastRemoteRuns: new Map(),
    resolveTaskResult,
  }
  settlement = new RunFinishedSettlement(deps, { autoRecoveryDelayMs: 0, maxAutoRecoveryRounds: 2 })
  return {
    queue,
    settlement,
    runSessions,
    sent,
    active,
    get sessionLogFails() {
      return sessionLogFails
    },
    set sessionLogFails(fn) {
      sessionLogFails = fn
    },
  }
}
const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

function scenario(
  id: string,
  title: string,
  checks: Array<{ id: string; passed: boolean; detail: string }>,
  notes: string[] = [],
): LongTaskScenarioResult {
  return {
    id,
    title,
    category: 'product-mechanism',
    status: checks.every((c) => c.passed) ? 'passed' : 'failed',
    checks,
    notes,
  }
}

export const longTaskRunners: Array<() => Promise<LongTaskScenarioResult>> = [
  async function e81() {
    const h = makeQueueHarness()
    h.runSessions.set('run-1', 'sess-1')
    h.active.add('sess-1')
    h.queue.append('sess-1', 'second')
    h.active.delete('sess-1')
    const first = h.settlement.handle(runEvent())
    h.queue.append('sess-1', 'third')
    const blocked = h.sent.length === 0 && h.queue.snapshot('sess-1').items.length === 2
    const state = h.settlement.sessionSettlementState('sess-1')
    h.settlement.retryPending()
    await flush()
    const released = h.sent.length === 1 && h.sent[0]?.text === 'second'
    cleanup()
    return scenario('E81', '待补偿期间追加桌面消息不提前派发', [
      { id: 'E81-pending', passed: first.status === 'pending-recovery', detail: String(first.status) },
      { id: 'E81-blocked', passed: blocked, detail: `sent=${h.sent.length} state=${state}` },
      { id: 'E81-release-once', passed: released, detail: JSON.stringify(h.sent) },
    ])
  },
  async function e82() {
    const h = makeQueueHarness()
    h.runSessions.set('run-1', 'sess-1')
    h.active.add('sess-1')
    h.queue.append('sess-1', 'desktop')
    h.active.delete('sess-1')
    h.settlement.handle(runEvent())
    const enqueued = h.queue.enqueue('sess-1', 'remote', 'req-r')
    const blocked = h.sent.length === 0 && enqueued.status === 'queued' && enqueued.position === 2
    h.settlement.retryPending()
    await flush()
    cleanup()
    return scenario('E82', '待补偿期间追加 Remote 消息不提前派发', [
      { id: 'E82-queued', passed: blocked, detail: JSON.stringify(enqueued) },
      {
        id: 'E82-order',
        passed: h.sent.map((s) => s.text).join(',') === 'desktop',
        detail: JSON.stringify(h.sent),
      },
    ])
  },
  async function e83() {
    const h = makeQueueHarness()
    h.runSessions.set('run-1', 'sess-1')
    h.active.add('sess-1')
    h.queue.append('sess-1', 'queued-1')
    h.active.delete('sess-1')
    h.settlement.handle(runEvent())
    // 用户取消后补偿与新任务竞争：补偿成功也不派发已取消队列。
    h.queue.markUserStopped('sess-1')
    h.settlement.retryPending()
    await flush()
    const stoppedNoDispatch = h.sent.length === 0
    const paused = h.queue.snapshot('sess-1').paused === true
    // 取消后重新追加的新任务在结算完成后按统一资格判断不自动越过显式暂停。
    h.queue.append('sess-1', 'new-task')
    await flush()
    const stillPaused = h.queue.snapshot('sess-1').paused === true
    cleanup()
    return scenario('E83', '补偿、取消与新任务竞争：用户取消优先', [
      { id: 'E83-cancel-priority', passed: stoppedNoDispatch, detail: JSON.stringify(h.sent) },
      { id: 'E83-paused', passed: paused && stillPaused, detail: `paused=${paused}` },
    ])
  },
  async function e84() {
    const h = makeQueueHarness(['sess-1', 'sess-2'])
    h.runSessions.set('run-1', 'sess-1')
    h.active.add('sess-1')
    h.queue.append('sess-1', 's1-wait')
    h.active.delete('sess-1')
    h.settlement.handle(runEvent({ runId: 'run-1', sessionId: 'sess-1' }))
    h.queue.onRunFinished('sess-2', 'done')
    h.queue.append('sess-2', 's2-run')
    await flush()
    cleanup()
    return scenario('E84', '多个会话独立运行：单会话待补偿不阻塞其他会话', [
      {
        id: 'E84-independent',
        passed: h.sent.length === 1 && h.sent[0]?.sessionId === 'sess-2',
        detail: JSON.stringify(h.sent),
      },
      {
        id: 'E84-s1-preserved',
        passed: h.queue.snapshot('sess-1').items.length === 1 && h.settlement.sessionSettlementState('sess-1') === 'pending-recovery',
        detail: `state=${h.settlement.sessionSettlementState('sess-1')}`,
      },
    ])
  },
  async function e85() {
    const steps = Array.from({ length: 8 }, (_, i) => ({
      text: `步骤${i + 1}`,
      status: (i < 5 ? 'completed' : i === 5 ? 'in_progress' : 'pending') as SessionTaskItem['status'],
    }))
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '全部完成', taskPlan: steps })
    return scenario('E85', '创建八步计划但仅完成五步', [
      { id: 'E85-not-completed', passed: !result.succeeded && result.kind === 'plan-incomplete', detail: result.kind },
      { id: 'E85-counts', passed: result.taskPlan?.completed === 5 && result.taskPlan?.open === 3, detail: JSON.stringify(result.taskPlan) },
    ])
  },
  async function e86() {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, verification: 'failed', verificationConfigured: true },
      text: '完成',
      taskPlan: [{ text: 'a', status: 'completed' }, { text: 'b', status: 'completed' }],
    })
    return scenario('E86', '任务计划全部完成但验收失败', [
      { id: 'E86-verification', passed: result.kind === 'verification-failed' && !result.succeeded, detail: result.kind },
    ])
  },
  async function e87() {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, unresolvedFailures: 1, unresolvedTools: ['edit'], unresolvedDetails: ['edit 失败'] },
      text: '完成',
      taskPlan: [{ text: 'a', status: 'completed' }],
    })
    return scenario('E87', '任务计划存在未解决工具失败', [
      { id: 'E87-unresolved', passed: result.kind === 'unresolved-failures' && !result.succeeded, detail: result.kind },
    ])
  },
  async function e88() {
    const store = makeStore()
    const items = store.plan('sess-1', ['核心', '可选清理', '旧兼容'], { runId: 'run-1', goal: 'g' })
    store.setStatus('sess-1', items[0]!.id, 'completed', { runId: 'run-1' })
    store.setStatus('sess-1', items[1]!.id, 'cancelled', { blockReason: '用户取消', runId: 'run-1' })
    store.setStatus('sess-1', items[2]!.id, 'not_applicable', { blockReason: '需求变更', runId: 'run-1' })
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '完成剩余', taskPlan: store.list('sess-1') })
    cleanup()
    return scenario('E88', '用户取消部分目标不永久阻塞', [
      { id: 'E88-completed', passed: result.succeeded && result.kind === 'completed', detail: result.reason },
      {
        id: 'E88-plan-counts',
        passed: result.taskPlan?.cancelled === 1 && result.taskPlan?.notApplicable === 1 && result.taskPlan?.open === 0,
        detail: JSON.stringify(result.taskPlan),
      },
    ])
  },
  async function e89() {
    const store = makeStore()
    store.plan('sess-1', ['旧步骤 1', '旧步骤 2'], { runId: 'run-1', goal: '旧需求' })
    const updated = store.plan('sess-1', ['旧步骤 1', '新增步骤 A', '新增步骤 B'], {
      runId: 'run-1',
      goal: '旧需求 + 追加新要求',
    })
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '只做了旧步骤', taskPlan: updated })
    cleanup()
    return scenario('E89', '用户追加新需求后计划更新并绑定新目标', [
      { id: 'E89-new-goal', passed: updated[0]?.goal?.includes('追加新要求') === true, detail: updated[0]?.goal ?? '' },
      { id: 'E89-not-complete', passed: !result.succeeded && result.taskPlan?.open === 3, detail: result.kind },
    ])
  },
  async function e90() {
    const store = makeStore()
    const first = store.plan('sess-1', ['按 JSON 输出'], { runId: 'run-1', goal: '输出 JSON' })
    store.setStatus('sess-1', first[0]!.id, 'completed', { runId: 'run-1' })
    const changed = store.plan('sess-1', ['按 CSV 输出'], { runId: 'run-2', goal: '改为 CSV 输出' })
    store.setStatus('sess-1', changed[0]!.id, 'completed', { runId: 'run-2' })
    const inRun2 = store.planForRun('sess-1', 'run-2')
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '按 CSV 做了', taskPlan: inRun2 })
    cleanup()
    return scenario('E90', '用户修改原始目标后旧计划被替换', [
      { id: 'E90-goal', passed: changed[0]?.goal === '改为 CSV 输出' && changed.length === 1, detail: changed[0]?.goal ?? '' },
      { id: 'E90-old-not-bound', passed: store.planForRun('sess-1', 'run-1').length === 0, detail: `len=${store.planForRun('sess-1', 'run-1').length}` },
      { id: 'E90-bound-new', passed: result.succeeded && result.kind === 'completed', detail: result.reason },
    ])
  },
  async function e91() {
    const store = makeStore()
    const old = store.plan('sess-1', ['遗留步骤 1', '遗留步骤 2'], { runId: 'run-old', goal: '旧任务' })
    store.setStatus('sess-1', old[0]!.id, 'completed', { runId: 'run-old' })
    const planForNew = store.planForRun('sess-1', 'run-new')
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '这是新问题的回答', taskPlan: planForNew })
    cleanup()
    return scenario('E91', '旧计划不干扰新的独立问题', [
      { id: 'E91-unbound', passed: planForNew.length === 0, detail: `len=${planForNew.length}` },
      { id: 'E91-completed', passed: result.succeeded && result.kind === 'completed', detail: result.reason },
    ])
  },
  async function e92() {
    const store = makeStore()
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '这是解释', taskPlan: store.planForRun('sess-1', 'run-qa') })
    const prem = detectPrematureFinish({ status: 'done', taskPlan: summarizeTaskPlan(store.planForRun('sess-1', 'run-qa')) })
    cleanup()
    return scenario('E92', '普通问答无需创建计划', [
      { id: 'E92-none', passed: store.list('sess-1').length === 0, detail: 'no plan created' },
      { id: 'E92-completed', passed: result.succeeded && result.kind === 'completed', detail: result.reason },
      { id: 'E92-no-premature', passed: !prem.premature, detail: JSON.stringify(prem.reasons) },
    ])
  },
  async function e93() {
    const store = makeStore()
    const items = store.plan('sess-1', ['读项目', '改代码', '写测试', '跑构建', '更新文档'], {
      runId: 'run-1',
      goal: '创建三个文件并修改两个已有文件后跑通测试',
    })
    store.setStatus('sess-1', items[0]!.id, 'completed', { runId: 'run-1' })
    store.setStatus('sess-1', items[1]!.id, 'in_progress', { runId: 'run-1' })
    // 模拟多次自动压缩后：每次 provider 请求重新注入同一份有界提醒。
    const first = formatTaskContinuityReminder(store.list('sess-1'))
    const second = formatTaskContinuityReminder(store.list('sess-1'))
    cleanup()
    return scenario('E93', '多次压缩后剩余任务仍然存在', [
      { id: 'E93-goal', passed: Boolean(first?.includes('创建三个文件')), detail: first?.slice(0, 120) ?? '' },
      { id: 'E93-remaining', passed: Boolean(first?.includes('写测试') && first?.includes('更新文档')), detail: first ?? '' },
      { id: 'E93-bounded', passed: (first?.length ?? 999) < 500 && first === second, detail: `len=${first?.length}` },
    ])
  },
  async function e94() {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-r18-eval-reopen-'))
    tempDirs.push(dir)
    const store = new SessionTaskStore(dir)
    const items = store.plan('sess-1', ['步骤一', '步骤二'], { runId: 'run-1', goal: '重启后继续未完成工作' })
    store.setStatus('sess-1', items[0]!.id, 'completed', { runId: 'run-1' })
    const reopened = new SessionTaskStore(dir)
    const list = reopened.list('sess-1')
    // 会话重新打开后模型读取计划（task_list）→ 本轮接管该计划。
    reopened.touch('sess-1', 'run-resume')
    const resumePlan = reopened.planForRun('sess-1', 'run-resume')
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '只做了部分', taskPlan: resumePlan })
    cleanup()
    return scenario('E94', '重启会话后继续未完成工作', [
      { id: 'E94-persisted', passed: list.length === 2 && list[0]?.status === 'completed', detail: list.map((i) => i.status).join(',') },
      { id: 'E94-resume-bound', passed: resumePlan.length === 2, detail: `len=${resumePlan.length}` },
      { id: 'E94-not-complete', passed: !result.succeeded && result.kind === 'plan-incomplete', detail: result.kind },
    ])
  },
  async function e95() {
    const store = makeStore()
    const items = store.plan('sess-1', ['A 读取', 'B 修改', 'C 授权工具', 'D 写测试', 'E 文档'], {
      runId: 'run-1',
      goal: '多步骤任务',
    })
    const find = (p: string) => items.find((i) => i.text.startsWith(p))!
    for (const p of ['A', 'B', 'D', 'E']) {
      store.setStatus('sess-1', find(p).id, 'completed', { runId: 'run-1' })
    }
    store.setStatus('sess-1', find('C').id, 'blocked', { blockReason: '等待授权', runId: 'run-1' })
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '完成独立步骤', taskPlan: store.list('sess-1') })
    cleanup()
    return scenario('E95', '一个步骤阻塞后继续独立工作', [
      { id: 'E95-independent-done', passed: result.taskPlan?.completed === 4, detail: JSON.stringify(result.taskPlan) },
      { id: 'E95-honest', passed: !result.succeeded && result.kind === 'blocked' && result.reason.includes('等待授权'), detail: result.reason },
    ])
  },
  async function e96() {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, childUndelivered: 1 },
      text: '子 Agent 说完成了',
    })
    return scenario('E96', '父子 Agent 交付结果不一致', [
      { id: 'E96-not-completed', passed: !result.succeeded && result.kind === 'partial', detail: result.reason },
    ])
  },
  async function e97() {
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '文件写好了',
      changes: [],
      deliverables: [{ path: 'src/a.ts', kind: 'file' } as never],
    })
    return scenario('E97', '工具成功但交付文件内容错误/缺失', [
      { id: 'E97-unmatched', passed: result.unmatchedDeliverables === 1 && !result.succeeded, detail: result.reason },
    ])
  },
  async function e98() {
    const store = makeStore()
    const items = store.plan('sess-1', ['改 a.ts', '改 b.ts'], { runId: 'run-1', goal: '改两个文件' })
    store.setStatus('sess-1', items[0]!.id, 'completed', { runId: 'run-1' })
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '改了一个文件',
      changes: [{ path: 'src/a.ts', added: 2, removed: 0 }],
      taskPlan: store.list('sess-1'),
    })
    cleanup()
    return scenario('E98', '多文件任务部分成功', [
      { id: 'E98-partial', passed: !result.succeeded && result.kind === 'plan-incomplete' && result.taskPlan?.open === 1, detail: result.reason },
    ])
  },
  async function e99() {
    const store = makeStore()
    const items = store.plan('sess-1', ['写文件', '改配置', '跑测试'], { runId: 'run-1', goal: '中断后继续' })
    store.setStatus('sess-1', items[0]!.id, 'completed', { runId: 'run-1', turnId: 'run-1' })
    // 中断后继续：已完成步骤保留，不被重置/重复要求执行。
    const resumed = store.touch('sess-1', 'run-2')
    const completed = resumed.filter((i) => i.status === 'completed').length
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '继续完成剩余', taskPlan: resumed })
    cleanup()
    return scenario('E99', '中断继续后不重复执行已完成副作用', [
      { id: 'E99-completed-retained', passed: completed === 1, detail: `completed=${completed}` },
      { id: 'E99-remaining-recognized', passed: !result.succeeded && result.taskPlan?.open === 2, detail: result.reason },
    ])
  },
  async function e100() {
    const store = makeStore()
    const items = store.plan('sess-1', ['改源码', '补测试', '跑构建', '更新文档'], {
      runId: 'run-1',
      goal: '完整复杂开发任务',
    })
    for (const item of items) store.setStatus('sess-1', item.id, 'completed', { runId: 'run-1' })
    const complete = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, verification: 'passed', verificationConfigured: true },
      text: '全部完成并验证',
      changes: items.map((item, i) => ({ path: `file${i}.ts`, added: 1, removed: 0 })),
      taskPlan: store.list('sess-1'),
    })
    const failed = resolveTaskResult({
      status: 'done',
      outcome: { ...okOutcome, verification: 'failed', verificationConfigured: true },
      text: '全部完成',
      taskPlan: store.list('sess-1'),
    })
    cleanup()
    return scenario('E100', '完整复杂开发任务最终验收', [
      { id: 'E100-accepted', passed: complete.succeeded && complete.kind === 'completed' && complete.verified, detail: complete.reason },
      { id: 'E100-rejected-on-verify', passed: !failed.succeeded && failed.kind === 'verification-failed', detail: failed.kind },
    ])
  },
]
