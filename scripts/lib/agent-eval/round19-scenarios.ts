/**
 * 第十九轮 E101–E120：上下文管理与长期记忆准确性治理评测。
 *
 * 每项以确定性标记、真实产品模块/真实 Pi SDK 请求内容/文件状态验证；不调用真实模型。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveTaskResult, type MemoryItem, type SessionTaskItem, type TurnOutcomeSummary } from '@nioma/protocol'
import { SessionTaskStore } from '../../../apps/desktop/src/main/services/session-task-store'
import { MemoryStore } from '../../../apps/desktop/src/main/services/memory-store'
import { ProjectSessionStore } from '../../../apps/desktop/src/main/services/project-session-store'
import { contextMemories, selectMemoriesForInjection } from '../../../apps/desktop/src/main/services/memory-retrieval'
import { visibleMemories, viewerOfSession } from '../../../apps/desktop/src/main/services/memory-scope'
import { recordInferredMemories } from '../../../apps/desktop/src/main/services/memory-inference'
import { createMemoryHostHandler, type MemoryToolRequest } from '../../../apps/desktop/src/main/services/memory-host'
import { buildSystemPreamble } from '../../../apps/desktop/src/main/services/prompt-context'
import { analyzeContext } from '../../../apps/desktop/src/main/services/context-analysis'
import { planContextBudget } from '../../../apps/desktop/src/main/services/context-budget'
import { buildRealToolSet, toAnalysisToolDefinitions } from '../real-tools'
import { runCompactionContinuityScenario } from './compaction-continuity-harness'

export interface Round19ScenarioResult {
  id: string
  title: string
  category: 'product-mechanism' | 'product-integration'
  status: 'passed' | 'failed'
  checks: Array<{ id: string; passed: boolean; detail: string }>
  notes: string[]
}

const temps: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
function cleanupTemps(): void {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
}
const okOutcome: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}
function task(text: string, status: SessionTaskItem['status'], order = 0): SessionTaskItem {
  return { id: `t-${order}-${text}`, sessionId: 's', text, status, order, createdAt: 1, updatedAt: 1 }
}
function scenario(
  id: string,
  title: string,
  checks: Array<{ id: string; passed: boolean; detail: string }>,
  notes: string[] = [],
  category: Round19ScenarioResult['category'] = 'product-mechanism',
): Round19ScenarioResult {
  return {
    id,
    title,
    category,
    status: checks.every((c) => c.passed) ? 'passed' : 'failed',
    checks,
    notes,
  }
}

const runners: Array<() => Promise<Round19ScenarioResult>> = [
  async () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '步骤已跳过',
      taskPlan: [
        { text: '实现', status: 'skipped' },
        { text: '测试', status: 'skipped' },
      ],
    })
    return scenario('E101', '全部计划步骤跳过', [
      { id: 'E101-not-completed', passed: !result.succeeded && result.kind !== 'completed', detail: `${result.kind}:${result.reason}` },
      { id: 'E101-no-delivery', passed: result.kind === 'no-delivery' && result.taskPlan?.open === 0, detail: JSON.stringify(result.taskPlan) },
    ])
  },
  async () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '已跳过并取消',
      taskPlan: [
        { text: '取消项', status: 'cancelled', blockReason: '用户取消' },
        { text: '跳过项', status: 'skipped' },
      ],
    })
    return scenario('E102', '混合取消及跳过没有有效交付', [
      { id: 'E102-not-completed', passed: !result.succeeded && result.kind === 'cancelled', detail: `${result.kind}:${result.reason}` },
      { id: 'E102-zero-completed', passed: result.taskPlan?.completed === 0, detail: JSON.stringify(result.taskPlan) },
    ])
  },
  async () => {
    const store = new SessionTaskStore(tempDir('nioma-e103-'))
    store.plan('s1', ['步骤 A', '步骤 B'], { runId: 'run-1', goal: '旧目标' })
    const viewed = store.listForRun('s1', 'run-2', 'view')
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '当前进度 0/2', taskPlan: store.planForRun('s1', 'run-2') })
    return scenario('E103', '只查看旧任务不接管旧任务', [
      { id: 'E103-list', passed: viewed.length === 2, detail: `items=${viewed.length}` },
      { id: 'E103-unbound', passed: store.planForRun('s1', 'run-2').length === 0, detail: 'run-2 unbound' },
      { id: 'E103-answer-completed', passed: result.succeeded && result.kind === 'completed', detail: result.kind },
    ])
  },
  async () => {
    const store = new SessionTaskStore(tempDir('nioma-e104-'))
    const items = store.plan('s1', ['步骤 A', '步骤 B'], { runId: 'run-1', goal: '继续目标' })
    store.setStatus('s1', items[0]!.id, 'completed', { runId: 'run-1' })
    store.listForRun('s1', 'run-2', 'resume')
    const bound = store.planForRun('s1', 'run-2')
    store.setStatus('s1', bound[1]!.id, 'completed', { runId: 'run-2' })
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '已完成', taskPlan: store.planForRun('s1', 'run-2') })
    return scenario('E104', '明确继续旧任务', [
      { id: 'E104-bound', passed: bound.length === 2, detail: `items=${bound.length}` },
      { id: 'E104-completed', passed: result.succeeded && result.taskPlan?.completed === 2, detail: result.reason },
    ])
  },
  async () => {
    const store = new MemoryStore(join(tempDir('nioma-e105-'), 'memory.json'))
    store.add({ text: '项目 A 使用 Bun', projectId: 'pA' })
    const b = contextMemories(store, { sessionId: 's2', projectId: 'pA' }, 'Bun').items.map((m) => m.text)
    return scenario('E105', '同项目记忆跨会话共享', [
      { id: 'E105-shared', passed: b.includes('项目 A 使用 Bun'), detail: b.join(',') },
    ])
  },
  async () => {
    const store = new MemoryStore(join(tempDir('nioma-e106-'), 'memory.json'))
    store.add({ text: '项目 A 使用 Bun', projectId: 'pA' })
    store.add({ text: '项目 B 使用 npm', projectId: 'pB' })
    const b = visibleMemories(store.all(), { sessionId: 's2', projectId: 'pB' }).map((m) => m.text)
    return scenario('E106', '不同项目记忆隔离', [
      { id: 'E106-isolated', passed: b.includes('项目 B 使用 npm') && !b.includes('项目 A 使用 Bun'), detail: b.join(',') },
    ])
  },
  async () => {
    const store = new MemoryStore(join(tempDir('nioma-e107-'), 'memory.json'))
    store.add({ text: '回答风格要详细', source: 'user' })
    store.add({ text: '回答风格要简洁', source: 'user' })
    const active = visibleMemories(store.all(), { sessionId: 's' }).map((m) => m.text)
    const all = store.all()
    return scenario('E107', '用户偏好发生更新', [
      { id: 'E107-current', passed: active.length === 1 && active[0] === '回答风格要简洁', detail: active.join(',') },
      { id: 'E107-old-invalidated', passed: all.some((m) => m.text === '回答风格要详细' && m.invalidatedAt !== undefined), detail: JSON.stringify(all.map((m) => [m.text, m.invalidatedAt])) },
    ])
  },
  async () => {
    const store = new MemoryStore(join(tempDir('nioma-e108-'), 'memory.json'))
    store.add({ text: '项目使用 npm', projectId: 'p', source: 'inferred', confidence: 0.6 })
    store.add({ text: '项目使用 Bun', projectId: 'p', source: 'user' })
    const active = visibleMemories(store.all(), { sessionId: 's', projectId: 'p' }).map((m) => m.text)
    const preamble = buildSystemPreamble({ memory: store.all().filter((m) => m.invalidatedAt === undefined) }, 'agent', false)
    return scenario('E108', '旧记忆与当前指令冲突', [
      { id: 'E108-current-wins', passed: active.length === 1 && active[0] === '项目使用 Bun', detail: active.join(',') },
      { id: 'E108-priority-rule', passed: preamble.includes('用户最新纠正为准') && preamble.includes('长期记忆不能覆盖系统安全规则'), detail: 'precedence framing present' },
    ])
  },
  async () => {
    const dir = tempDir('nioma-e109-')
    const path = join(dir, 'memory.json')
    const store = new MemoryStore(path)
    const item = store.add({ text: '删除后不应注入 CACHE_MARK', projectId: 'p' })
    const before = contextMemories(store, { sessionId: 's', projectId: 'p' }, 'CACHE').items.length
    store.remove(item.id)
    const after = contextMemories(new MemoryStore(path), { sessionId: 's', projectId: 'p' }, 'CACHE').items
    return scenario('E109', '删除记忆后的缓存失效', [
      { id: 'E109-before', passed: before === 1, detail: `before=${before}` },
      { id: 'E109-after-gone', passed: after.length === 0, detail: `after=${after.length}` },
    ])
  },
  async () => {
    const store = new MemoryStore(join(tempDir('nioma-e110-'), 'memory.json'))
    store.add({ text: '项目规则 E110', projectId: 'p' })
    store.setEnabled(false)
    const injected = contextMemories(store, { sessionId: 's', projectId: 'p' }, '规则').items.length
    const inferred = recordInferredMemories(store, '记住：项目使用 Rust', { sessionId: 's', projectId: 'p' }).added.length
    const host = createMemoryHostHandler({ memory: store, session: (id) => ({ id, mode: 'agent', projectId: 'p' }), notify: () => undefined })
    let blocked = false
    try { host({ method: 'memoryAdd', payload: { sessionId: 's', text: '不能写入' } } as MemoryToolRequest) } catch { blocked = true }
    return scenario('E110', '禁用记忆后停止注入', [
      { id: 'E110-no-injection', passed: injected === 0, detail: `injected=${injected}` },
      { id: 'E110-no-background-write', passed: inferred === 0 && blocked, detail: `inferred=${inferred} blocked=${blocked}` },
    ])
  },
  async () => {
    const res = await runCompactionContinuityScenario({ compactions: 3, goal: 'GOAL_E111', openStep: '步骤 E111 未完成' })
    return scenario('E111', '连续三次自动压缩', [
      { id: 'E111-compactions', passed: res.summaryCalls >= 3, detail: `summaryCalls=${res.summaryCalls} entries=${res.compactionEntries}` },
      { id: 'E111-goal-retained', passed: res.finalRequestBody.includes('GOAL_E111') && res.finalRequestBody.includes('步骤 E111 未完成'), detail: 'goal/open step in final request' },
      { id: 'E111-continuity-block', passed: res.finalRequestBody.includes('<task-continuity>'), detail: 'continuity block present' },
    ], ['真实 Pi SDK + 本地 Mock Provider 请求内容验证'])
  },
  async () => {
    const res = await runCompactionContinuityScenario({ compactions: 5, goal: 'GOAL_E112', openStep: '步骤 E112 未完成' })
    return scenario('E112', '连续五次压缩后的目标保留', [
      { id: 'E112-compactions', passed: res.summaryCalls >= 5, detail: `summaryCalls=${res.summaryCalls} entries=${res.compactionEntries}` },
      { id: 'E112-goal', passed: res.finalRequestBody.includes('GOAL_E112') && res.finalRequestBody.includes('步骤 E112 未完成'), detail: 'goal/open step present' },
    ], ['真实 Pi SDK + 本地 Mock Provider 请求内容验证'])
  },
  async () => {
    const res = await runCompactionContinuityScenario({ compactions: 1, goal: 'GOAL_E113', openStep: '长输出后步骤', historyTurns: 12 })
    return scenario('E113', '超长工具输出与压缩', [
      { id: 'E113-compacted', passed: res.compactionEntries >= 1 && res.summaryCalls >= 1, detail: `entries=${res.compactionEntries}` },
      { id: 'E113-goal', passed: res.finalRequestBody.includes('GOAL_E113') && res.finalRequestBody.includes('长输出后步骤'), detail: 'goal retained' },
    ])
  },
  async () => {
    const res = await runCompactionContinuityScenario({ compactions: 1, goal: 'GOAL_E114', openStep: '失败后步骤', withFailure: true })
    return scenario('E114', '失败工具证据在压缩后保留', [
      { id: 'E114-failure-reminder', passed: res.finalRequestBody.includes('<unresolved-tool-failures>') && res.finalRequestBody.includes('FAIL_EVIDENCE_R19'), detail: 'failure evidence present after compaction' },
      { id: 'E114-goal', passed: res.finalRequestBody.includes('GOAL_E114'), detail: 'goal present' },
    ], ['真实 Pi SDK + 本地 Mock Provider；扩展 tool_result 追踪 + context hook 注入'])
  },
  async () => {
    const res = await runCompactionContinuityScenario({ compactions: 1, goal: 'GOAL_E115', openStep: '未完成计划 E115' })
    const parsed = JSON.parse(res.finalRequestBody) as { messages?: Array<{ role?: string; content?: unknown }> }
    const systemText = String(parsed.messages?.find((m) => m.role === 'system')?.content ?? '')
    return scenario('E115', '任务计划在压缩后保留', [
      { id: 'E115-plan', passed: systemText.includes('未完成计划 E115') && systemText.includes('后续步骤') && systemText.includes('GOAL_E115'), detail: 'plan steps and goal present in request system prompt after compaction' },
      { id: 'E115-session-tasks', passed: systemText.includes('<session-tasks>'), detail: 'session-tasks block present' },
    ])
  },
  async () => {
    const res = await runCompactionContinuityScenario({
      compactions: 1,
      goal: 'GOAL_E116',
      openStep: '重启恢复步骤',
      reopenAfterCompaction: true,
    })
    return scenario('E116', '压缩后重启继续', [
      { id: 'E116-summary', passed: res.finalRequestBody.includes('SUMMARY_R19'), detail: 'summary persisted across reopen' },
      { id: 'E116-goal', passed: res.finalRequestBody.includes('GOAL_E116') && res.finalRequestBody.includes('重启恢复步骤'), detail: 'goal retained after reopen' },
    ])
  },
  async () => {
    const [a, b] = await Promise.all([
      runCompactionContinuityScenario({ compactions: 1, goal: 'GOAL_PARENT_ISOLATED', openStep: '父步骤' }),
      runCompactionContinuityScenario({ compactions: 1, goal: 'GOAL_CHILD_ISOLATED', openStep: '子步骤' }),
    ])
    return scenario('E117', '多 Agent 上下文隔离', [
      { id: 'E117-a', passed: a.finalRequestBody.includes('GOAL_PARENT_ISOLATED') && !a.finalRequestBody.includes('GOAL_CHILD_ISOLATED'), detail: 'agent A isolated' },
      { id: 'E117-b', passed: b.finalRequestBody.includes('GOAL_CHILD_ISOLATED') && !b.finalRequestBody.includes('GOAL_PARENT_ISOLATED'), detail: 'agent B isolated' },
    ])
  },
  async () => {
    const store = new MemoryStore(join(tempDir('nioma-e118-'), 'memory.json'))
    store.add({ text: '项目使用 Bun 运行测试', projectId: 'p', source: 'user' })
    for (let i = 0; i < 500; i += 1) {
      store.add({ text: `窗口样式填充记忆 ${i}`, projectId: 'p', source: i % 3 === 0 ? 'inferred' : 'user' })
    }
    store.add({ text: '其他项目使用 Bun 运行测试', projectId: 'other', source: 'user' })
    const result = selectMemoriesForInjection(store.all(), { sessionId: 's', projectId: 'p' }, '怎么用 Bun 运行测试？', { maxItems: 24, maxChars: 6000 })
    return scenario('E118', '大量记忆的相关性检索', [
      { id: 'E118-top1', passed: result.ranked[0]?.text === '项目使用 Bun 运行测试', detail: result.ranked[0]?.text ?? '' },
      { id: 'E118-bounded', passed: result.items.length <= 24 && result.stats.totalChars <= 6000, detail: `selected=${result.items.length} chars=${result.stats.totalChars}` },
      { id: 'E118-scope', passed: !result.items.some((m) => m.projectId === 'other'), detail: 'no cross-project leak' },
    ], ['500 条合成记忆 + 确定性检索'])
  },
  async () => {
    const tools = buildRealToolSet({ scope: 'project', mode: 'agent', tools: 'auto' })
    const analysis = analyzeContext({
      scenarioId: 'E119',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: {
        projectInstructions: '# 规则\n' + '所有改动必须附测试与退出码。\n'.repeat(250),
        memory: [],
        todos: [],
        tasks: [task('任务', 'in_progress')],
        skills: [],
      },
      userInput: '继续任务',
      toolDefinitions: toAnalysisToolDefinitions(tools.tools as never),
    })
    const p8 = planContextBudget(analysis, 8192)
    const p32 = planContextBudget(analysis, 32768)
    const p128 = planContextBudget(analysis, 131072)
    return scenario('E119', '不同上下文窗口预算', [
      { id: 'E119-8k', passed: p8.overBudget && p8.shortfallTokens > 0 && Boolean(p8.degradation), detail: `shortfall=${p8.shortfallTokens}` },
      { id: 'E119-32k', passed: p32.availableInputBudget === 32768 - p32.outputReserveTokens, detail: `budget=${p32.availableInputBudget}` },
      { id: 'E119-128k', passed: p128.fits && p128.protectedTokens > 0, detail: `protected=${p128.protectedTokens}` },
    ])
  },
  async () => {
    const dir = tempDir('nioma-e120-')
    const rootA = join(dir, 'a')
    const rootB = join(dir, 'b')
    mkdirSync(rootA, { recursive: true })
    mkdirSync(rootB, { recursive: true })
    const projectsPath = join(dir, 'projects.json')
    const memoryPath = join(dir, 'memory.json')
    const sessionsDir = join(dir, 'sessions')
    let projects = new ProjectSessionStore(projectsPath)
    const project = projects.createProject({ name: 'A', root: rootA })
    const other = projects.createProject({ name: 'B', root: rootB })
    const sA = projects.createSession({ projectId: project.id, title: '历史任务', channelId: 'c', modelId: 'm', id: 'sA' })
    const sB = projects.createSession({ projectId: project.id, title: '新会话', channelId: 'c', modelId: 'm', id: 'sB' })
    const sOther = projects.createSession({ projectId: other.id, title: 'B 会话', channelId: 'c', modelId: 'm', id: 'sOther' })
    let memory = new MemoryStore(memoryPath)
    memory.add({ text: '项目 A 约定 E120', projectId: project.id, source: 'user' })
    memory.add({ text: '项目 B 约定 E120', projectId: other.id, source: 'user' })
    memory.add({ text: '会话 A 私有 E120', sessionId: sA.id, source: 'user' })
    let tasks = new SessionTaskStore(sessionsDir)
    const plan = tasks.plan(sA.id, ['已完成副作用', '未完成步骤'], { runId: 'run-a', goal: 'GOAL_E120' })
    tasks.setStatus(sA.id, plan[0]!.id, 'completed', { runId: 'run-a' })
    // 重启
    projects = new ProjectSessionStore(projectsPath)
    memory = new MemoryStore(memoryPath)
    tasks = new SessionTaskStore(sessionsDir)
    const viewerB = viewerOfSession(projects.getSession(sB.id)!)
    const visible = visibleMemories(memory.all(), viewerB).map((m) => m.text)
    const independent = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '新问题回答', taskPlan: tasks.planForRun(sB.id, 'run-b1') })
    const imported = tasks.resumeFrom(sA.id, sB.id, { runId: 'run-b2', goal: 'GOAL_E120' })
    const active = imported.find((i) => i.status === 'pending')!
    tasks.setStatus(sB.id, active.id, 'completed', { runId: 'run-b2' })
    const result = resolveTaskResult({ status: 'done', outcome: okOutcome, text: '继续完成', taskPlan: tasks.planForRun(sB.id, 'run-b2') })
    const otherVisible = visibleMemories(memory.all(), viewerOfSession(projects.getSession(sOther.id)!)).map((m) => m.text)
    return scenario('E120', '完整跨会话长任务连续性', [
      { id: 'E120-project-memory', passed: visible.includes('项目 A 约定 E120') && !visible.includes('项目 B 约定 E120') && !visible.includes('会话 A 私有 E120'), detail: visible.join(',') },
      { id: 'E120-default-independent', passed: independent.succeeded && tasks.planForRun(sB.id, 'run-b1').length === 0, detail: independent.kind },
      { id: 'E120-resume-preserves', passed: imported.length === 2 && imported.filter((i) => i.status === 'completed').length === 1, detail: JSON.stringify(imported.map((i) => i.status)) },
      { id: 'E120-resume-completes', passed: result.succeeded && result.taskPlan?.completed === 2, detail: result.reason },
      { id: 'E120-other-project', passed: otherVisible.includes('项目 B 约定 E120') && !otherVisible.includes('项目 A 约定 E120'), detail: otherVisible.join(',') },
    ])
  },
]

export const round19Runners: Array<() => Promise<Round19ScenarioResult>> = runners.map((run) => async () => {
  try {
    const result = await run()
    cleanupTemps()
    return result
  } catch (error) {
    cleanupTemps()
    return {
      id: run.name || 'E1xx',
      title: 'round19 scenario exception',
      category: 'product-mechanism',
      status: 'failed',
      checks: [{ id: 'exception', passed: false, detail: error instanceof Error ? error.message : String(error) }],
      notes: [],
    }
  }
})
