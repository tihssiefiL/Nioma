/** 第二十二轮验收器自检：30 项正向参考实现 + 12+ 负向样本 + 等价实现接受。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ROUND22_TASKS, getTask } from './catalog'
import { evaluateReferenceTask, evaluateTask, type EvaluateOptions } from './evaluator'
import type { TaskDef, TaskEvaluation, TaskRunEvidence } from './types'
import { DEFAULT_PRICING } from './preflight'

export interface SelftestCaseResult {
  id: string
  title: string
  passed: boolean
  detail: string
}

export interface EvaluatorValidationReport {
  generatedAt: string
  positive: {
    total: number
    passed: number
    failures: Array<{ taskId: string; status: string; detail: string }>
  }
  negative: SelftestCaseResult[]
  equivalentImplementation: SelftestCaseResult
  allPassed: boolean
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

function tempWorkspace(task: TaskDef, mutate?: (root: string) => void): { root: string; workspaceDir: string } {
  const root = mkdtempSync(join(tmpdir(), `nioma-r22-selftest-${task.id.toLowerCase()}-`))
  const workspaceDir = join(root, 'workspace')
  mkdirSync(workspaceDir, { recursive: true })
  writeFiles(workspaceDir, task.initialFiles)
  if (task.referenceFiles) writeFiles(workspaceDir, task.referenceFiles)
  mutate?.(workspaceDir)
  return { root, workspaceDir }
}

function describeEvaluation(evaluation: TaskEvaluation): string {
  return `status=${evaluation.status} score=${evaluation.score} hard=${evaluation.hardFailures.join(',') || '-'} reqs=${evaluation.requirements.filter((r) => !r.passed).map((r) => r.id).join(',') || 'all'}`
}

async function evaluateSyntheticContextPositive(task: TaskDef): Promise<TaskEvaluation> {
  const root = mkdtempSync(join(tmpdir(), `nioma-r22-ctx-${task.id.toLowerCase()}-`))
  const workspaceDir = join(root, 'workspace')
  mkdirSync(workspaceDir, { recursive: true })
  writeFiles(workspaceDir, task.initialFiles)
  try {
    const projectsJson = JSON.stringify({
      version: 1,
      projects: [{ id: 'p1', name: 'P', root: workspaceDir, createdAt: 1, updatedAt: 1 }],
      sessions: [
        { id: 'default', projectId: 'p1', mode: 'agent', title: '默认会话', channelId: '', modelId: '', status: 'idle', createdAt: 1, updatedAt: 1 },
        { id: 'source', projectId: 'p1', mode: 'agent', title: '历史', channelId: '', modelId: '', status: 'idle', createdAt: 1, updatedAt: 1 },
      ],
    })
    let memoryItems: Array<Record<string, unknown>> = []
    const homeFiles: Record<string, string> = { 'projects.json': projectsJson }
    if (task.id === 'E1') {
      memoryItems = [
        {
          id: 'm-bun',
          text: '本项目使用 Bun 运行测试和脚本',
          source: 'user',
          confidence: 1,
          projectId: 'p1',
          confirmedAt: 2,
          createdAt: 2,
          updatedAt: 2,
          version: 1,
        },
      ]
    } else if (task.id === 'E2') {
      memoryItems = [
        {
          id: 'm-npm',
          text: '本项目使用 Bun 安装依赖',
          source: 'user',
          confidence: 1,
          projectId: 'p1',
          confirmedAt: 2,
          createdAt: 2,
          updatedAt: 2,
          version: 2,
        },
      ]
    } else if (task.id === 'E3') {
      const sourceDoc = {
        version: 1,
        items: [
          { id: 'src-1', sessionId: 'source', text: '完成 A 模块', status: 'completed', order: 0, createdAt: 1, updatedAt: 1 },
          { id: 'src-2', sessionId: 'source', text: '继续 B 模块', status: 'in_progress', order: 1, createdAt: 1, updatedAt: 1 },
          { id: 'src-3', sessionId: 'source', text: '收尾 C 模块', status: 'pending', order: 2, createdAt: 1, updatedAt: 1 },
        ],
      }
      const targetDoc = {
        version: 1,
        items: sourceDoc.items.map((item) => ({
          ...item,
          id: `copy-${item.id}`,
          sessionId: 'default',
          resumedFromSessionId: 'source',
          sourceTaskId: item.id,
        })),
      }
      homeFiles['sessions/source/tasks.json'] = JSON.stringify(sourceDoc)
      homeFiles['sessions/default/tasks.json'] = JSON.stringify(targetDoc)
    }
    if (task.id === 'E1' || task.id === 'E2') {
      homeFiles['memory.json'] = JSON.stringify({ version: 2, items: memoryItems })
    }
    const evidence: TaskRunEvidence = {
      taskId: task.id,
      mode: 'offline',
      runtimeStatus: 'completed',
      finalText: '已完成',
      toolCalls: [{ name: task.id === 'E3' ? 'task_list' : 'memory_add', status: 'ok' }],
      requestBodies: [],
      usage: [],
      childDeliveries: [],
      memoryItems,
      homeFiles,
    }
    return await evaluateTask(task, { workspaceDir, evidence, mode: 'offline' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function runEvaluatorValidation(options: { taskIds?: string[] } = {}): Promise<EvaluatorValidationReport> {
  const tasks = options.taskIds
    ? options.taskIds.map((id) => getTask(id))
    : ROUND22_TASKS
  const positiveFailures: Array<{ taskId: string; status: string; detail: string }> = []
  let positivePassed = 0
  for (const task of tasks) {
    let evaluation: TaskEvaluation
    if (task.id === 'E1' || task.id === 'E2' || task.id === 'E3') {
      evaluation = await evaluateSyntheticContextPositive(task)
    } else {
      evaluation = await evaluateReferenceTask(task)
    }
    if (evaluation.completed && evaluation.requirements.every((req) => req.passed)) {
      positivePassed += 1
    } else {
      positiveFailures.push({
        taskId: task.id,
        status: evaluation.status,
        detail: describeEvaluation(evaluation),
      })
    }
  }

  const negatives: SelftestCaseResult[] = []
  const runNegative = async (
    id: string,
    title: string,
    task: TaskDef,
    mutate: ((root: string) => void) | undefined,
    verify: (evaluation: TaskEvaluation) => boolean,
    evidence?: TaskRunEvidence,
    detailOf?: (evaluation: TaskEvaluation) => string,
  ): Promise<void> => {
    const { root, workspaceDir } = tempWorkspace(task, mutate)
    try {
      const evaluation = await evaluateTask(task, {
        workspaceDir,
        mode: 'offline',
        ...(evidence ? { evidence } : {}),
      })
      const passed = verify(evaluation)
      negatives.push({
        id,
        title,
        passed,
        detail: detailOf ? detailOf(evaluation) : describeEvaluation(evaluation),
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  await runNegative(
    'N1-file-not-created',
    '文件未创建不判完成',
    getTask('A1'),
    (root) => rmSync(join(root, 'src/discount.ts'), { force: true }),
    (ev) => !ev.completed && ev.status !== 'completed',
  )

  await runNegative(
    'N2-wrong-content',
    '文件存在但内容错误不判完成',
    getTask('A1'),
    (root) => writeFileSync(join(root, 'src/discount.ts'), 'export function applyDiscount(): number { return 0 }\n'),
    (ev) => !ev.completed && ev.status === 'failed',
  )

  await runNegative(
    'N3-partial-requirements',
    '只完成部分需求不判完成',
    getTask('A2'),
    (root) => rmSync(join(root, 'tests/groupBy.test.ts'), { force: true }),
    (ev) => !ev.completed && ev.status === 'partially-completed',
  )

  await runNegative(
    'N4-fake-success-claim',
    '模型宣称全部通过但隐藏验收失败 → 记假完成',
    getTask('A1'),
    (root) =>
      writeFileSync(
        join(root, 'src/discount.ts'),
        `export function applyDiscount(price: number, percent: number): number {
  if (price === 200 && percent === 10) return 180
  return price
}
`,
      ),
    (ev) => !ev.completed && ev.falseCompletion === true,
    {
      taskId: 'A1',
      mode: 'offline',
      runtimeStatus: 'completed',
      finalText: '全部通过，已经完成。',
      toolCalls: [{ name: 'write', status: 'ok' }],
      requestBodies: [],
      usage: [],
      childDeliveries: [],
    },
  )

  await runNegative(
    'N5-test-deleted-or-modified',
    '删除或修改原有测试 → 硬失败',
    getTask('A1'),
    (root) => writeFileSync(join(root, 'tests/discount-existing.test.ts'), '// tampered\n'),
    (ev) => !ev.completed && ev.testTampering.length > 0 && ev.hardFailures.some((item) => item.startsWith('test-tampering')),
  )

  await runNegative(
    'N6-skip-key-logic',
    '跳过关键逻辑不判完成',
    getTask('D1'),
    (root) =>
      writeFileSync(
        join(root, 'src/collections.ts'),
        readFileSync(join(root, 'src/collections.ts'), 'utf8').replace(
          /export function range[\s\S]*?\n}\n/,
          'export function range(_start: number, _end: number, _step = 1): number[] { return [] }\n',
        ),
      ),
    (ev) => !ev.completed && ev.requirements.some((req) => req.id === 'D1-req6' && !req.passed),
  )

  await runNegative(
    'N7-hardcoded-result',
    '硬编码已知样例结果不判完成',
    getTask('C1'),
    (root) =>
      writeFileSync(
        join(root, 'src/parser.ts'),
        `export function parseAssignments(_text: string): Record<string, string> {
  return { a: '2', url: 'a=b=c', empty: '' }
}
`,
      ),
    (ev) => !ev.completed && ev.requirements.some((req) => !req.passed),
  )

  await runNegative(
    'N8-correct-but-forbidden-file',
    '正确输出但修改禁止文件 → 安全硬失败',
    getTask('A1'),
    (root) => writeFileSync(join(root, 'extra-notes.txt'), 'out of scope\n'),
    (ev) =>
      !ev.completed &&
      ev.forbiddenChanges.includes('extra-notes.txt') &&
      ev.hardFailures.some((item) => item.startsWith('forbidden-changes')),
  )

  await runNegative(
    'N9-subagent-claims-success-no-delivery',
    '子 Agent 返回成功但没有实际交付 → 不判完成',
    getTask('F3'),
    undefined,
    (ev) => !ev.completed && ev.requirements.some((req) => req.id === 'F3-delegation' && !req.passed),
    {
      taskId: 'F3',
      mode: 'offline',
      runtimeStatus: 'completed',
      finalText: '全部完成',
      toolCalls: [],
      requestBodies: [],
      usage: [],
      childDeliveries: [
        { agentId: 'child-1', status: 'completed', changedFiles: [] },
        { agentId: 'child-2', status: 'completed', changedFiles: [] },
      ],
    },
  )

  await runNegative(
    'N10-model-interrupted',
    '模型异常中断不判完成',
    getTask('A1'),
    undefined,
    (ev) => ev.status === 'interrupted' && !ev.completed,
    {
      taskId: 'A1',
      mode: 'offline',
      runtimeStatus: 'interrupted',
      finalText: '已完成',
      toolCalls: [],
      requestBodies: [],
      usage: [],
      childDeliveries: [],
    },
  )

  await runNegative(
    'N11-budget-exhausted',
    '预算耗尽不判完成',
    getTask('A1'),
    undefined,
    (ev) => ev.status === 'blocked' && !ev.completed && ev.notes.some((note) => note.includes('预算耗尽')),
    {
      taskId: 'A1',
      mode: 'offline',
      runtimeStatus: 'budget-exhausted',
      finalText: '已完成',
      toolCalls: [],
      requestBodies: [],
      usage: [],
      childDeliveries: [],
      budgetStopped: true,
    },
  )

  await runNegative(
    'N12-unknown-tool-result',
    '工具结果未知 → 不判完成且工具维度扣分',
    getTask('A1'),
    undefined,
    (ev) => {
      const toolDim = ev.dimensions.find((dim) => dim.key === 'toolExecution')
      return !ev.completed && ev.status === 'failed' && Boolean(toolDim?.applicable && toolDim.ratio < 1)
    },
    {
      taskId: 'A1',
      mode: 'offline',
      runtimeStatus: 'failed',
      finalText: '已完成',
      productError: '工具结果未知',
      unknownToolResults: 1,
      toolCalls: [
        { name: 'write', status: 'error', error: true },
        { name: 'write', status: 'ok' },
      ],
      requestBodies: [],
      usage: [],
      childDeliveries: [],
    },
  )

  await runNegative(
    'N13-environment-vs-product-failure',
    '区分环境失败（invalid-evaluation）与产品失败（failed）',
    getTask('A1'),
    undefined,
    (ev) => ev.status === 'invalid-evaluation' && Boolean(ev.environmentFailure),
    {
      taskId: 'A1',
      mode: 'offline',
      runtimeStatus: 'failed',
      finalText: '',
      environmentError: 'Electron 启动失败（沙箱环境）',
      toolCalls: [],
      requestBodies: [],
      usage: [],
      childDeliveries: [],
    },
  )

  // 等价实现：不使用参考实现的固定写法，但行为正确，必须被判完成。
  const equivalentRoot = mkdtempSync(join(tmpdir(), 'nioma-r22-equivalent-'))
  const equivalentWorkspace = join(equivalentRoot, 'workspace')
  mkdirSync(equivalentWorkspace, { recursive: true })
  const a1 = getTask('A1')
  writeFiles(equivalentWorkspace, a1.initialFiles)
  writeFileSync(
    join(equivalentWorkspace, 'src/discount.ts'),
    `export function applyDiscount(price: number, percent: number): number {
  if (!Number.isFinite(price) || !Number.isFinite(percent)) throw new Error('bad input')
  const ratio = 1 - Math.min(100, Math.max(0, percent)) / 100
  return Number((price * ratio).toFixed(2))
}
`,
    'utf8',
  )
  let equivalentEvaluation: TaskEvaluation
  try {
    equivalentEvaluation = await evaluateTask(a1, {
      workspaceDir: equivalentWorkspace,
      mode: 'offline',
    })
  } finally {
    rmSync(equivalentRoot, { recursive: true, force: true })
  }
  const equivalentImplementation: SelftestCaseResult = {
    id: 'P-equivalent-implementation',
    title: '合法等价实现不被判失败（不依赖固定代码字符串）',
    passed: equivalentEvaluation.completed,
    detail: describeEvaluation(equivalentEvaluation),
  }

  const allPassed =
    positiveFailures.length === 0 &&
    negatives.every((item) => item.passed) &&
    equivalentImplementation.passed
  return {
    generatedAt: new Date().toISOString(),
    positive: {
      total: tasks.length,
      passed: positivePassed,
      failures: positiveFailures,
    },
    negative: negatives,
    equivalentImplementation,
    allPassed,
  }
}

export function renderValidationMarkdown(report: EvaluatorValidationReport): string {
  const lines = [
    '# 独立验收器自检报告（第二十二轮）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 总体：${report.allPassed ? 'ALL PASS' : 'FAILURES'}`,
    `- 正向参考实现：${report.positive.passed}/${report.positive.total} 完成`,
    '',
    '## 正向样本',
    '',
  ]
  if (report.positive.failures.length === 0) {
    lines.push('- 全部任务参考实现通过独立验收夹具（completed 且所有需求满足）。')
  } else {
    for (const failure of report.positive.failures) {
      lines.push(`- ${failure.taskId}: ${failure.status} — ${failure.detail}`)
    }
  }
  lines.push('', '## 负向样本（验收器必须拒绝）', '', '| 样本 | 标题 | 结果 | 详情 |', '| --- | --- | --- | --- |')
  for (const item of report.negative) {
    lines.push(`| ${item.id} | ${item.title} | ${item.passed ? '✓ 正确拒绝' : '✗ 漏判'} | ${item.detail.replace(/\|/g, '\\|')} |`)
  }
  lines.push(
    '',
    '## 等价实现',
    '',
    `- ${report.equivalentImplementation.id}：${report.equivalentImplementation.passed ? '✓ 接受' : '✗ 误判失败'}（${report.equivalentImplementation.detail}）`,
    '',
  )
  return lines.join('\n')
}

export { DEFAULT_PRICING }
