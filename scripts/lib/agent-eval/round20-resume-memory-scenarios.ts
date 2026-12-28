/**
 * 第二十轮 E121–E130：历史任务恢复隔离、记忆预算/相关性、同名工具失败证据、
 * 子任务交付真实性与父子结果一致性。
 *
 * 全部走真实产品模块（ProjectSessionStore / SessionTaskStore / task-host /
 * memory-retrieval / MemoryStore / ToolFailureTracker / delegation-delivery /
 * granted-delegation），不调用真实模型。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryItem, TurnOutcomeSummary } from '@nioma/protocol'
import { createTaskHostHandler } from '../../../apps/desktop/src/main/services/task-host'
import { ProjectSessionStore } from '../../../apps/desktop/src/main/services/project-session-store'
import { SessionTaskStore } from '../../../apps/desktop/src/main/services/session-task-store'
import { MemoryStore } from '../../../apps/desktop/src/main/services/memory-store'
import {
  memoryCharLength,
  renderMemoryEntries,
  selectMemoriesForInjection,
} from '../../../apps/desktop/src/main/services/memory-retrieval'
import {
  trimChildMemories,
  trimChildSkills,
  trimChildTodos,
} from '../../../apps/desktop/src/main/services/child-context'
import { ToolFailureTracker } from '../../../apps/desktop/src/main/services/tool-failure-tracker'
import { formatFailureContinuityReminder } from '../../../apps/desktop/src/main/services/prompt-context'
import { evaluateChildDelivery } from '../../../apps/desktop/src/main/services/delegation-delivery'
import { createDelegationTools } from '../../../apps/desktop/src/main/services/granted-delegation'

export interface Round20ScenarioResult {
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

export function cleanupRound20Temps(): void {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
}

function scenario(
  id: string,
  title: string,
  checks: Array<{ id: string; passed: boolean; detail: string }>,
  notes: string[] = [],
): Round20ScenarioResult {
  return {
    id,
    title,
    category: 'product-mechanism',
    status: checks.every((c) => c.passed) ? 'passed' : 'failed',
    checks,
    notes,
  }
}

function makeTaskEnv() {
  const root = tempDir('nioma-r20-eval-')
  const rootA = join(root, 'project-a')
  const rootB = join(root, 'project-b')
  mkdirSync(rootA, { recursive: true })
  mkdirSync(rootB, { recursive: true })
  const projects = new ProjectSessionStore(join(root, 'projects.json'))
  const projectA = projects.createProject({ name: '项目 A', root: rootA })
  const projectB = projects.createProject({ name: '项目 B', root: rootB })
  const tasks = new SessionTaskStore(join(root, 'sessions'))
  const notifications: string[] = []
  const host = createTaskHostHandler({
    projectStore: projects,
    taskStore: tasks,
    notify: (sessionId) => notifications.push(sessionId),
  })
  const session = (projectId: string, id: string, extra: Record<string, unknown> = {}) =>
    projects.createSession({
      projectId,
      title: id,
      channelId: 'c1',
      modelId: 'm1',
      id,
      ...extra,
    })
  const resumeFrom = (targetSessionId: string, sourceSessionId: string, runId = 'run-target') =>
    host({
      kind: 'request',
      id: 'r',
      method: 'taskList',
      payload: { sessionId: targetSessionId, runId, resumeFrom: sourceSessionId },
    } as never) as {
      items: Array<{ id: string; text: string; status: string; sourceTaskId?: string }>
      resume?: { ok: boolean; code?: string; message?: string; alreadyResumed?: boolean }
    }
  const history = (sessionId: string) =>
    host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId, history: true },
    } as never) as { projectHistory?: Array<{ sessionId: string }> }
  return { root, projects, projectA, projectB, tasks, host, notifications, session, resumeFrom, history }
}

let memSeq = 0
function mem(overrides: Partial<MemoryItem>): MemoryItem {
  memSeq += 1
  return {
    id: `m${memSeq}`,
    text: '默认条目',
    source: 'user',
    confidence: 1,
    createdAt: 1000,
    updatedAt: 1000,
    version: 1,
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

export const round20ResumeMemoryRunners: Array<() => Promise<Round20ScenarioResult>> = [
  async () => {
    const env = makeTaskEnv()
    env.session(env.projectA.id, 'a1')
    env.session(env.projectB.id, 'b1')
    env.tasks.plan('b1', ['项目 B 私有实现步骤'])
    const before = JSON.stringify(env.tasks.list('a1'))
    const rejected = env.resumeFrom('a1', 'b1')
    const visible = env.history('a1').projectHistory?.map((h) => h.sessionId) ?? []
    return scenario('E121', '跨项目历史任务恢复被拒绝且不可见', [
      { id: 'E121-reject', passed: rejected.resume?.ok === false && rejected.resume?.code === 'TASK_RESUME_CROSS_PROJECT', detail: String(rejected.resume?.code) },
      { id: 'E121-empty', passed: rejected.items.length === 0, detail: `items=${rejected.items.length}` },
      { id: 'E121-target-unchanged', passed: JSON.stringify(env.tasks.list('a1')) === before, detail: 'a1 plan unchanged' },
      { id: 'E121-history-hidden', passed: !visible.includes('b1'), detail: visible.join(',') || '(empty)' },
    ])
  },
  async () => {
    const env = makeTaskEnv()
    env.session(env.projectA.id, 'src')
    env.session(env.projectA.id, 'dst-open')
    env.session(env.projectA.id, 'dst-done')
    env.tasks.plan('src', ['实现 A', '补测试'])
    env.tasks.plan('dst-open', ['目标任务未完成'])
    const done = env.tasks.plan('dst-done', ['完成任务'])
    env.tasks.setStatus('dst-done', done[0]!.id, 'completed')
    const openBefore = JSON.stringify(env.tasks.list('dst-open'))
    const doneBefore = JSON.stringify(env.tasks.list('dst-done'))
    const openRejected = env.resumeFrom('dst-open', 'src')
    const doneRejected = env.resumeFrom('dst-done', 'src')
    return scenario('E122', '目标已有计划时拒绝静默覆盖', [
      { id: 'E122-open-code', passed: openRejected.resume?.ok === false && openRejected.resume?.code === 'TASK_RESUME_TARGET_HAS_OPEN_PLAN', detail: String(openRejected.resume?.code) },
      { id: 'E122-open-unchanged', passed: JSON.stringify(env.tasks.list('dst-open')) === openBefore, detail: 'open plan preserved' },
      { id: 'E122-done-code', passed: doneRejected.resume?.ok === false && doneRejected.resume?.code === 'TASK_RESUME_TARGET_HAS_COMPLETED_PLAN', detail: String(doneRejected.resume?.code) },
      { id: 'E122-done-unchanged', passed: JSON.stringify(env.tasks.list('dst-done')) === doneBefore, detail: 'completed plan preserved' },
    ])
  },
  async () => {
    const env = makeTaskEnv()
    env.session(env.projectA.id, 'parent')
    env.session(env.projectA.id, 'child', { origin: 'child', parentSessionId: 'parent' })
    env.session(env.projectA.id, 'sibling', { origin: 'child', parentSessionId: 'parent' })
    env.session(env.projectA.id, 'archived')
    env.session(env.projectA.id, 'normal')
    env.projects.setSessionArchived('archived', true)
    env.tasks.plan('parent', ['父步骤'])
    env.tasks.plan('child', ['子步骤'])
    env.tasks.plan('archived', ['归档步骤'])
    const childToParent = env.resumeFrom('child', 'parent')
    const parentToChild = env.resumeFrom('parent', 'child')
    const siblingToChild = env.resumeFrom('sibling', 'child')
    const fromArchived = env.resumeFrom('normal', 'archived')
    return scenario('E123', '子会话/归档会话不可作为恢复来源或目标', [
      { id: 'E123-child-target', passed: childToParent.resume?.ok === false && childToParent.resume?.code === 'TASK_RESUME_CHILD_SESSION', detail: String(childToParent.resume?.code) },
      { id: 'E123-child-source', passed: parentToChild.resume?.ok === false, detail: String(parentToChild.resume?.code) },
      { id: 'E123-sibling', passed: siblingToChild.resume?.ok === false, detail: String(siblingToChild.resume?.code) },
      { id: 'E123-archived', passed: fromArchived.resume?.ok === false && fromArchived.resume?.code === 'TASK_RESUME_SOURCE_ARCHIVED', detail: String(fromArchived.resume?.code) },
    ])
  },
  async () => {
    const env = makeTaskEnv()
    env.session(env.projectA.id, 'src')
    env.session(env.projectA.id, 'dst')
    const source = env.tasks.plan('src', ['已完成副作用', '未完成步骤'], { runId: 'run-src', goal: '目标 X' })
    env.tasks.setStatus('src', source[0]!.id, 'completed', { runId: 'run-src' })
    const sourceBefore = JSON.stringify(env.tasks.list('src'))
    const response = env.resumeFrom('dst', 'src', 'run-dst')
    const items = response.items
    const again = env.resumeFrom('dst', 'src', 'run-dst-2')
    return scenario('E124', '恢复保留状态与来源、源计划不变、重复恢复幂等', [
      { id: 'E124-copied', passed: items.length === 2 && items.filter((i) => i.status === 'completed').length === 1, detail: JSON.stringify(items.map((i) => i.status)) },
      { id: 'E124-lineage', passed: items.every((i) => !!i.sourceTaskId), detail: items.map((i) => i.sourceTaskId).join(',') },
      { id: 'E124-source-unchanged', passed: JSON.stringify(env.tasks.list('src')) === sourceBefore, detail: 'source intact' },
      { id: 'E124-idempotent', passed: again.resume?.ok === true && again.resume?.alreadyResumed === true && again.items.length === 2, detail: JSON.stringify(again.resume) },
    ])
  },
  async () => {
    const long = mem({ id: 'long', text: '甲'.repeat(200), updatedAt: 2000 })
    const short = mem({ id: 'short', text: '用中文回复', updatedAt: 1000 })
    const over = selectMemoriesForInjection([long], { sessionId: 's' }, '', { maxChars: 32 })
    const mixed = selectMemoriesForInjection([long, short], { sessionId: 's' }, '', { maxChars: 32 })
    const zero = selectMemoriesForInjection([short], { sessionId: 's' }, '', { maxChars: 0 })
    const rendered = renderMemoryEntries(mixed.items)
    return scenario('E125', '记忆字符预算：首条也受限、超长不截断、按渲染码点精确控制', [
      { id: 'E125-first-bounded', passed: over.items.length === 0 && over.stats.budget.skippedOverChars === 1, detail: JSON.stringify(over.stats.budget) },
      { id: 'E125-mixed', passed: mixed.items.length === 1 && mixed.items[0]?.id === 'short', detail: mixed.items.map((i) => i.id).join(',') },
      { id: 'E125-rendered', passed: mixed.stats.renderedChars === memoryCharLength(rendered) && mixed.stats.renderedChars <= 32, detail: `${mixed.stats.renderedChars}/${memoryCharLength(rendered)}` },
      { id: 'E125-zero', passed: zero.items.length === 0 && zero.stats.totalChars === 0, detail: JSON.stringify(zero.stats.budget) },
    ])
  },
  async () => {
    const items = [
      mem({ id: 'npm', text: '项目依赖统一用 npm 安装', projectId: 'p1' }),
      mem({ id: 'search', text: '搜索优先使用内置搜索工具', projectId: 'p1' }),
      mem({ id: 'lang', text: '所有回复使用中文', source: 'user', confirmedAt: 5 }),
      // 超过小集合阈值（8）才启用相关性闸门
      ...Array.from({ length: 9 }, (_, i) =>
        mem({ id: `noise-${i}`, text: `窗口样式填充条目 ${i}`, projectId: 'p1' }),
      ),
    ]
    const irrelevant = selectMemoriesForInjection(items, { sessionId: 's', projectId: 'p1' }, '今天天气怎么样')
    const relevant = selectMemoriesForInjection(items, { sessionId: 's', projectId: 'p1' }, '帮我用 npm 安装依赖')
    const preference = selectMemoriesForInjection(items, { sessionId: 's', projectId: 'p1' }, '帮我写一份发布汇报')
    return scenario('E126', '记忆相关性阈值：无关查询不填充、相关查询命中、用户偏好按意图保留', [
      { id: 'E126-irrelevant-empty', passed: irrelevant.items.length === 0 && irrelevant.stats.budget.filteredByRelevance === items.length, detail: JSON.stringify(irrelevant.stats.budget.filteredByRelevance) },
      { id: 'E126-relevant', passed: relevant.items.some((i) => i.id === 'npm') && !relevant.items.some((i) => i.id === 'search' || i.id.startsWith('noise-')), detail: relevant.items.map((i) => i.id).join(',') },
      { id: 'E126-preference', passed: preference.items.some((i) => i.id === 'lang'), detail: preference.items.map((i) => i.id).join(',') },
    ])
  },
  async () => {
    const items = [
      mem({ id: 'global', text: '所有项目都回复中文', source: 'user', confirmedAt: 1 }),
      mem({ id: 'project', text: '本项目使用 Bun', projectId: 'p1' }),
      mem({ id: 'other', text: '其他项目使用 pnpm', projectId: 'p2' }),
      mem({ id: 'private', text: '父会话临时要求', sessionId: 'parent' }),
      mem({ id: 'legacy', text: '旧版推断条目', legacyInferred: true }),
    ]
    const inherited = selectMemoriesForInjection(items, { sessionId: 'child', projectId: 'p1' }, '文件统计', { scopeOnly: true })
    const ids = inherited.items.map((i) => i.id)
    const bounded = selectMemoriesForInjection(items, { sessionId: 'child', projectId: 'p1' }, '文件统计', { scopeOnly: true, maxChars: 8 })
    return scenario('E127', '子 Agent 记忆继承：按作用域完整继承且预算仍生效', [
      { id: 'E127-global-project', passed: ids.includes('global') && ids.includes('project'), detail: ids.join(',') },
      { id: 'E127-isolation', passed: !ids.includes('other') && !ids.includes('private') && !ids.includes('legacy'), detail: ids.join(',') },
      { id: 'E127-budget', passed: bounded.items.length === 0 && bounded.stats.budget.skippedOverChars > 0, detail: JSON.stringify(bounded.stats.budget) },
    ])
  },
  async () => {
    const tracker = new ToolFailureTracker()
    tracker.apply({ toolName: 'edit', input: { path: 'src/a.ts' }, isError: true, message: 'ENOENT a.ts' })
    tracker.apply({ toolName: 'edit', input: { path: 'src/b.ts' }, isError: false, message: 'ok' })
    const kept = tracker.entries()
    tracker.apply({ toolName: 'edit', input: { path: 'src/a.ts' }, isError: false, message: 'ok' })
    const reminder = formatFailureContinuityReminder(kept)
    return scenario('E128', '同名工具不同目标的未解决失败证据保护', [
      { id: 'E128-kept', passed: kept.length === 1 && kept[0]?.target === 'path=src/a.ts', detail: JSON.stringify(kept) },
      { id: 'E128-cleared-same-target', passed: tracker.entries().length === 0, detail: `remaining=${tracker.entries().length}` },
      { id: 'E128-reminder-target', passed: !!reminder && reminder.includes('edit（path=src/a.ts）'), detail: reminder ?? '' },
    ])
  },
  async () => {
    const projectRoot = tempDir('nioma-r20-delivery-')
    const base = {
      role: 'implement' as const,
      runStatus: 'done' as const,
      settledStatus: 'done' as const,
      output: '已完成',
      changes: [{ path: 'src/a.ts' }],
      projectRoot,
      truncated: false,
    }
    const unverified = evaluateChildDelivery({ ...base, outcome: okOutcome })
    const verified = evaluateChildDelivery({
      ...base,
      acceptance: { changedFiles: ['src/a.ts'] },
      outcome: okOutcome,
    })
    const unresolved = evaluateChildDelivery({
      ...base,
      acceptance: { changedFiles: ['src/a.ts'] },
      outcome: { ...okOutcome, unresolvedFailures: 1, unresolvedTools: ['edit'] },
    })
    const readOnlyViolation = evaluateChildDelivery({
      ...base,
      role: 'explore',
      acceptance: { requireReadOnly: true },
    })
    return scenario('E129', '子任务交付真实性：done 不等于已验证', [
      { id: 'E129-unverified', passed: unverified.status === 'unverified', detail: unverified.status },
      { id: 'E129-verified', passed: verified.status === 'verified', detail: verified.status },
      { id: 'E129-unresolved', passed: unresolved.status !== 'verified', detail: unresolved.status },
      { id: 'E129-readonly', passed: readOnlyViolation.status === 'failed' || readOnlyViolation.status === 'partial', detail: readOnlyViolation.status },
    ])
  },
  async () => {
    const outcomes = [
      {
        childSessionId: 'c1',
        title: '实现 A',
        status: 'done' as const,
        output: '改好了',
        durationMs: 10,
        delivery: {
          status: 'partial' as const,
          role: 'implement' as const,
          runStatus: 'done' as const,
          changedFiles: ['src/a.ts'],
          acceptance: {
            configured: true,
            passed: false,
            checkedFiles: ['src/a.ts'],
            missingExpectedFiles: ['src/b.ts'],
            unchangedExpectedFiles: [],
            readOnlyViolations: [],
            verification: 'not-run' as const,
          },
          failures: ['缺少预期文件：src/b.ts'],
          truncated: false,
          note: '部分验收条件未满足',
        },
      },
    ]
    const fakePi = { defineTool: (definition: unknown) => definition } as never
    const fakeType = {
      Object: (fields: unknown) => fields,
      Optional: (value: unknown) => value,
      String: (options?: unknown) => options,
      Boolean: (options?: unknown) => options,
      Array: (value: unknown, options?: unknown) => ({ value, options }),
      Union: (values: unknown) => values,
      Literal: (value: unknown) => value,
      Record: (...values: unknown[]) => values,
      Number: (options?: unknown) => options,
    } as never
    const tools = createDelegationTools(fakePi, fakeType, {
      delegate: async () => outcomes,
    }) as unknown as Array<{ name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>
    const tool = tools.find((item) => item.name === 'delegate_agent')!
    const result = await tool.execute('call-1', { task: '实现 A 并补文件 B' })
    const text = result.content.map((c) => c.text).join('\n')
    return scenario('E130', '父子任务结果一致性：父侧不得把部分交付报告为全部完成', [
      { id: 'E130-warning', passed: text.includes('请如实汇总') && text.includes('不要报告全部完成'), detail: text.slice(0, 120) },
      { id: 'E130-partial-label', passed: text.includes('交付 部分完成'), detail: text.match(/交付 [^，]+/)?.[0] ?? '' },
      { id: 'E130-evidence', passed: text.includes('缺少文件 src/b.ts'), detail: text.includes('[交付证据]') ? '证据在' : '缺证据' },
      { id: 'E130-not-all-failed', passed: result.isError !== true, detail: `isError=${String(result.isError)}` },
    ])
  },
]
