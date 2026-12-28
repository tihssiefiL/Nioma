/**
 * 第二十轮：单 Agent 与 2/4/8 Agent 对比基准（机制级，确定性离线）。
 *
 * 口径（严格区分，不伪装真实模型速度）：
 * - 工作负载：8 个相互独立、只读的分析工作单元，每个单元固定耗时 `unitMs`；
 * - 1 Agent（单 Agent）：1 个子任务串行完成 8 个单元（墙钟 ≈ 8×unitMs）；
 * - 2/4/8 Agent：同一批 8 个单元均分给 2/4/8 个并行子任务；
 * - 使用真实产品调度器 DelegationService + DelegationConcurrencyGovernor 与真实
 *   墙钟计时，仅运行时是确定性延迟模拟（不调用模型，不代表真实模型耗时）；
 * - 8 Agent 需要两个父会话（产品默认单父最多 4 个子任务）并显式放宽 limits；
 *   同时额外记录默认 limits 下的结果，如实展示默认并发上限带来的排队。
 *
 * 用法：bun run scripts/benchmark-multi-agent-round20.ts [--out <dir>]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AttachmentService } from '../apps/desktop/src/main/services/attachment-service'
import type { ChannelService } from '../apps/desktop/src/main/services/channel-service'
import { DelegationService } from '../apps/desktop/src/main/services/delegation-service'
import type { DelegationLimits } from '../apps/desktop/src/main/services/delegation-governor'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import type { ProjectTodoStore } from '../apps/desktop/src/main/services/project-todo-store'
import type { SessionTaskStore } from '../apps/desktop/src/main/services/session-task-store'
import type { SkillStore } from '../apps/desktop/src/main/services/skill-store'
import {
  CHILD_MEMORY_MAX_CHARS,
  trimChildMemories,
  trimChildSkills,
} from '../apps/desktop/src/main/services/child-context'
import { concurrencyStats, speedupVs, type TimeInterval } from './lib/agent-eval/multi-agent-metrics'
import { parseOutDir } from './lib/cli-out'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round20/raw'
const TASK_COUNT = 8
const UNIT_MS = 40
const REPETITIONS = 5

interface Sample {
  wallMs: number
  maxConcurrency: number
  sumChildMs: number
  queueWaitMs: number
  childStarts: number
}

interface CaseResult {
  label: string
  agents: number
  limits: 'scaled' | 'default'
  repetitions: number
  samplesMs: number[]
  medianMs: number
  minMs: number
  maxMs: number
  speedupVsSingle: number | null
  maxConcurrency: number
  childStarts: number
  queueWaitMs: number
  notes: string[]
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
}

function unitsFor(agents: number, taskIndex: number): number {
  return TASK_COUNT / agents // 8 个单元均分：1→8, 2→4, 4→2, 8→1
}

function makeParent(store: ProjectSessionStore, projectId: string, index: number): string {
  return store.createSession({
    projectId,
    title: `父会话-${index}`,
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'agent',
  }).id
}

async function runOnce(agents: number, limits: Partial<DelegationLimits> | undefined): Promise<Sample> {
  const root = mkdtempSync(join(tmpdir(), 'nioma-r20-bench-'))
  try {
    const projectRoot = join(root, 'project')
    mkdirSync(projectRoot, { recursive: true })
    const store = new ProjectSessionStore(join(root, 'projects.json'))
    const project = store.createProject({ name: 'Demo', root: projectRoot })
    const parentIds = [makeParent(store, project.id, 0)]
    if (agents > 4) parentIds.push(makeParent(store, project.id, 1))
    const intervals = new Map<string, { startedAt: number; finishedAt?: number }>()
    let seq = 0
    const service = new DelegationService({
      store,
      sessionLog: new SessionLog(join(root, 'sessions')),
      runtime: {
        startRun: async (input) => {
          const match = /T-(\d+)/.exec(input.input)
          const taskIndex = match ? Number(match[1]) : 0
          const duration = unitsFor(agents, taskIndex) * UNIT_MS
          const runId = `run-${input.sessionId}`
          intervals.set(input.sessionId, { startedAt: Date.now() })
          setTimeout(() => {
            const interval = intervals.get(input.sessionId)
            if (interval) interval.finishedAt = Date.now()
            service.handleRunFinished({
              runId,
              sessionId: input.sessionId,
              status: 'done',
              text: 'ok',
            })
          }, duration)
          return { runId }
        },
        cancelRun: async () => undefined,
      },
      channels: {
        getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1'], apiKey: 'k' }),
      } as unknown as ChannelService,
      memory: new MemoryStore(join(root, 'memory.json')),
      skills: { catalogForSession: () => [] } as unknown as SkillStore,
      todos: { list: () => [] } as unknown as ProjectTodoStore,
      tasks: { list: () => [] } as unknown as SessionTaskStore,
      attachments: { generatedRoot: (id: string) => join(root, 'gen', id) } as unknown as AttachmentService,
      newId: () => `child-${++seq}`,
      ...(limits ? { limits } : {}),
    })

    const policy = { writeScope: 'readonly' as const }
    const batches: Array<{ parentId: string; tasks: Array<{ task: string; role: 'explore' }> }> = []
    if (agents <= 4) {
      batches.push({
        parentId: parentIds[0]!,
        tasks: Array.from({ length: agents }, (_, i) => ({ task: `分析单元组 T-${i}`, role: 'explore' as const })),
      })
    } else {
      for (let p = 0; p < 2; p += 1) {
        batches.push({
          parentId: parentIds[p]!,
          tasks: Array.from({ length: 4 }, (_, i) => ({
            task: `分析单元组 T-${p * 4 + i}`,
            role: 'explore' as const,
          })),
        })
      }
    }

    const startedAt = Date.now()
    const results = await Promise.all(
      batches.map((batch, index) =>
        service.delegateWith({
          sessionId: batch.parentId,
          runId: `bench-run-${agents}-${repIndex()}-${index}`,
          items: batch.tasks,
          policy,
        }),
      ),
    )
    const wallMs = Date.now() - startedAt
    const finishedIntervals: TimeInterval[] = [...intervals.entries()]
      .filter(([, v]) => v.finishedAt !== undefined)
      .map(([id, v]) => ({ id, startedAt: v.startedAt, finishedAt: v.finishedAt! }))
    const stats = concurrencyStats(finishedIntervals)
    const queueWaitMs = results.flat().reduce((sum, item) => sum + (item.queueWaitMs ?? 0), 0)
    return {
      wallMs,
      maxConcurrency: stats.maxConcurrency,
      sumChildMs: stats.sumDurationMs ?? 0,
      queueWaitMs,
      childStarts: intervals.size,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

let repCounter = 0
function repIndex(): number {
  return repCounter++
}

async function runCase(
  label: string,
  agents: number,
  limits: Partial<DelegationLimits> | undefined,
  limitsKind: 'scaled' | 'default',
  notes: string[] = [],
): Promise<CaseResult> {
  const samples: Sample[] = []
  for (let i = 0; i < REPETITIONS; i += 1) {
    samples.push(await runOnce(agents, limits ? limitsFor(agents, limits) : undefined))
  }
  const samplesMs = samples.map((s) => s.wallMs)
  return {
    label,
    agents,
    limits: limitsKind,
    repetitions: REPETITIONS,
    samplesMs,
    medianMs: median(samplesMs),
    minMs: Math.min(...samplesMs),
    maxMs: Math.max(...samplesMs),
    speedupVsSingle: null,
    maxConcurrency: Math.max(...samples.map((s) => s.maxConcurrency)),
    childStarts: Math.max(...samples.map((s) => s.childStarts)),
    queueWaitMs: Math.round(samples.reduce((sum, s) => sum + s.queueWaitMs, 0) / samples.length),
    notes,
  }
}

function limitsFor(agents: number, extra: Partial<DelegationLimits>): Partial<DelegationLimits> {
  return {
    maxGlobal: agents,
    maxGlobalMultiParent: agents,
    maxPerParent: 4,
    maxPerProject: agents,
    ...extra,
  }
}

async function main(): Promise<void> {
  const outDir = parseOutDir(process.argv.slice(2), DEFAULT_OUT).outDir
  mkdirSync(outDir, { recursive: true })
  const cases: CaseResult[] = []
  cases.push(await runCase('1 Agent（单 Agent 串行 8 单元）', 1, {}, 'scaled', ['单个子任务串行完成 8 个单元']))
  cases.push(await runCase('2 Agent（均分 8 单元）', 2, {}, 'scaled'))
  cases.push(await runCase('4 Agent（均分 8 单元）', 4, {}, 'scaled'))
  cases.push(
    await runCase('8 Agent（2 父 × 4 子，放宽 limits）', 8, {}, 'scaled', [
      '产品默认单父最多 4 个子任务，8 Agent 需要两个父会话',
      '为测量扩展性显式放宽 maxGlobal/maxPerProject 到 8',
    ]),
  )
  cases.push(
    await runCase('8 Agent（默认 limits：maxGlobal=4）', 8, undefined, 'default', [
      '真实产品默认并发上限：超过 4 的子任务排队',
      '用来对比放宽 limits 与默认限制的差异，不将放宽结果冒充默认行为',
    ]),
  )

  const single = cases.find((c) => c.agents === 1 && c.limits === 'scaled')!
  for (const item of cases) item.speedupVsSingle = speedupVs(single.medianMs, item.medianMs)

  // 子 Agent 上下文成本（字符 / 估算 Token=ceil(chars/4)）：模拟 200 条项目记忆 + 80 条技能
  const rawMemories = Array.from({ length: 200 }, (_, i) => ({
    text: `项目约定条目 ${i}：` + '约定细节'.repeat(12),
    projectId: i % 2 === 0 ? 'p1' : undefined,
    updatedAt: 1000 + i,
  }))
  const keptMemories = trimChildMemories(rawMemories)
  const rawSkills = Array.from({ length: 80 }, (_, i) => ({
    name: `skill-${i}`,
    description: '技能说明'.repeat(80),
  }))
  const keptSkills = trimChildSkills(rawSkills)
  const rawChars =
    rawMemories.reduce((sum, item) => sum + item.text.length, 0) +
    rawSkills.reduce((sum, skill) => sum + (skill.description?.length ?? 0), 0)
  const keptChars =
    keptMemories.reduce((sum, item) => sum + item.text.length, 0) +
    keptSkills.reduce((sum, skill) => sum + ((skill as { description?: string }).description?.length ?? 0), 0)
  const childContextCost = {
    rawMemories: rawMemories.length,
    keptMemories: keptMemories.length,
    memoryCharLimit: CHILD_MEMORY_MAX_CHARS,
    rawSkills: rawSkills.length,
    keptSkills: keptSkills.length,
    rawChars,
    keptChars,
    savedChars: rawChars - keptChars,
    savedRatio: rawChars > 0 ? Math.round((1 - keptChars / rawChars) * 1000) / 1000 : 0,
    estimatedTokensBefore: Math.ceil(rawChars / 4),
    estimatedTokensAfter: Math.ceil(keptChars / 4),
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mode: 'deterministic-offline-mechanism',
    realModelUsed: false,
    childContextCost,
    workload: {
      taskCount: TASK_COUNT,
      unitMs: UNIT_MS,
      repetitions: REPETITIONS,
      description: '8 个独立只读分析单元，每个单元由确定性延迟模拟；真实产品调度器 + 真实墙钟',
    },
    limitsNote:
      'DelegationService 默认 maxGlobal=4/maxPerProject=4/maxPerParent=4；8 Agent 的扩展性场景显式放宽，另记录默认 limits 作为真实默认行为对照。',
    singleAgentMedianMs: single.medianMs,
    cases,
  }
  writeFileSync(join(outDir, 'multi-agent-benchmark.json'), JSON.stringify(report, null, 2))
  const md = [
    '# 单 Agent 与 2/4/8 Agent 对比基准（第二十轮）',
    '',
    `- 生成时间：${report.generatedAt}`,
    '- 层级：确定性离线机制基准（真实 DelegationService/Governor + 真实计时，延迟为模拟；未调用真实模型）',
    `- 工作负载：${TASK_COUNT} 个独立只读单元，每单元 ${UNIT_MS}ms，重复 ${REPETITIONS} 次取中位数`,
    '- 限制说明：单父最多 4 子任务；8 Agent 场景显式放宽 limits 到 8，同时保留默认 limits 对照',
    '',
    '| 场景 | 中位墙钟(ms) | 最小–最大(ms) | 相对单 Agent 加速比 | 最大实际并发 | 子任务启动数 | 平均排队(ms) | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...cases.map(
      (c) =>
        `| ${c.label} | ${c.medianMs} | ${c.minMs}–${c.maxMs} | ${c.speedupVsSingle?.toFixed(2) ?? '-'}× | ${c.maxConcurrency} | ${c.childStarts} | ${c.queueWaitMs} | ${c.notes.join('；')} |`,
    ),
    '',
    '> 口径：只测机制级墙钟与调度并发，不代表真实模型推理速度；默认 limits 下 8 Agent 会排队，这是产品并发保护而非性能缺陷。',
    '',
    '## 子 Agent 上下文成本（字符预算裁剪）',
    '',
    `- 记忆：${childContextCost.rawMemories} 条输入 → ${childContextCost.keptMemories} 条（字符上限 ${CHILD_MEMORY_MAX_CHARS}）`,
    `- 技能：${childContextCost.rawSkills} 条 → ${childContextCost.keptSkills} 条（描述截断至 200 字符）`,
    `- 字符：${childContextCost.rawChars} → ${childContextCost.keptChars}（节省 ${(childContextCost.savedRatio * 100).toFixed(1)}%）`,
    `- 估算 Token（ceil(chars/4)）：${childContextCost.estimatedTokensBefore} → ${childContextCost.estimatedTokensAfter}`,
    '',
  ].join('\n')
  writeFileSync(join(outDir, 'multi-agent-benchmark.md'), md)
  console.log(`multi-agent benchmark → ${outDir}/multi-agent-benchmark.{json,md}`)
  for (const c of cases) {
    console.log(`${c.label}: median=${c.medianMs}ms speedup=${c.speedupVsSingle?.toFixed(2)}x maxConcurrency=${c.maxConcurrency}`)
  }
}

main().catch((error) => {
  console.error('[benchmark-multi-agent-round20] failed:', error)
  process.exitCode = 1
})
