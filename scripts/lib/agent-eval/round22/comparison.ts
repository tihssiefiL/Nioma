/**
 * 第二十二轮单 Agent 与多 Agent 公平对比设计（真实模型对照尚未运行时为 NOT RUN）。
 *
 * 公平性约束：相同模型、相同任务输入、相同初始项目、相同验收标准、相同安全限制、
 * 相同总费用上限与单任务预算口径。区分三种模式：
 * - single：纯单 Agent 对照（禁用子 Agent）；
 * - model-chosen：允许最多 N 个 Agent，由模型自主决定是否委派；
 * - forced：评测夹具强制要求委派（F 类任务）。
 */
import { computeOverlap } from '../real-eval'
import type { ChildDeliveryView } from './types'

export interface AgentConfig {
  id: 'single' | 'multi-2' | 'multi-4'
  label: string
  maxAgents: 1 | 2 | 4
  delegation: 'disabled' | 'model-chosen' | 'forced'
  description: string
}

export const AGENT_CONFIGS: AgentConfig[] = [
  {
    id: 'single',
    label: '单 Agent',
    maxAgents: 1,
    delegation: 'disabled',
    description: '纯单 Agent 对照：不启用子 Agent，所有工作在当前会话完成',
  },
  {
    id: 'multi-2',
    label: '最多 2 个 Agent',
    maxAgents: 2,
    delegation: 'model-chosen',
    description: '允许最多 2 个并发 Agent；可由模型自主选择是否委派',
  },
  {
    id: 'multi-4',
    label: '最多 4 个 Agent',
    maxAgents: 4,
    delegation: 'model-chosen',
    description: '允许最多 4 个并发 Agent；可由模型自主选择是否委派',
  },
]

export const COMPARISON_DESIGN = {
  controlledVariables: [
    '相同模型名称与渠道配置',
    '相同任务输入与追加提示',
    '相同初始项目文件（独立临时项目）',
    '相同隐藏验收夹具与完成判定',
    '相同工具权限与安全边界',
    '相同单任务与总费用上限',
  ],
  modes: ['single（纯单 Agent 对照）', 'model-chosen（模型自主选择委派）', 'forced（夹具强制委派）'],
  metrics: [
    '实际总耗时',
    '总模型请求数',
    '总输入 Token / 总输出 Token',
    '总费用',
    '子任务并发重叠率',
    '子任务有效交付率',
    '最终任务通过率',
    '失败原因分布',
    '每项成功任务平均费用',
    '每项成功任务平均耗时',
  ],
  fairnessNote:
    '不预设多 Agent 必然更好；同时报告成本、耗时与通过率，模型自主委派与夹具强制委派分开统计。',
} as const

export interface ComparisonObservation {
  taskId: string
  passed: boolean
  durationMs: number
  requestCount: number
  inputTokens: number
  outputTokens: number
  costCny: number
  childDeliveries: ChildDeliveryView[]
  failureReasons?: string[]
}

export interface ConfigMetrics {
  configId: AgentConfig['id']
  label: string
  executedTasks: number
  passedTasks: number
  passRate: number | null
  durationMs: number
  requestCount: number
  inputTokens: number
  outputTokens: number
  costCny: number
  overlapRate: number | null
  maxConcurrency: number
  childDeliveryCount: number
  effectiveChildDeliveryCount: number
  childDeliveryRate: number | null
  failureReasons: Record<string, number>
  avgCostPerSuccessCny: number | null
  avgDurationPerSuccessMs: number | null
  dataSource: 'real-model' | 'mock-provider' | 'not-run'
}

export interface ComparisonSummary {
  generatedAt: string
  model: string | null
  dataSource: 'real-model' | 'mock-provider' | 'not-run'
  realModelStatus: 'NOT RUN' | 'RUN'
  configs: ConfigMetrics[]
  design: typeof COMPARISON_DESIGN
  notes: string[]
}

function effectiveDelivery(item: ChildDeliveryView): boolean {
  return (
    item.status === 'completed' &&
    item.changedFiles.length > 0 &&
    item.verified !== false
  )
}

export function summarizeComparison(input: {
  config: AgentConfig
  model?: string | null
  dataSource: 'real-model' | 'mock-provider' | 'not-run'
  observations: ComparisonObservation[]
}): ConfigMetrics {
  const observations = input.observations
  const executed = observations.length
  const passed = observations.filter((item) => item.passed).length
  const childDeliveries = observations.flatMap((item) => item.childDeliveries)
  const effective = childDeliveries.filter(effectiveDelivery).length
  const intervals: Array<{ startedAt: number; finishedAt: number }> = []
  let offset = 0
  for (const observation of observations) {
    const local: Array<{ startedAt: number; finishedAt: number }> = []
    for (const child of observation.childDeliveries) {
      if (typeof child.startedAt === 'number' && typeof child.finishedAt === 'number' && child.finishedAt > child.startedAt) {
        local.push({ startedAt: child.startedAt - offset, finishedAt: child.finishedAt - offset })
      }
    }
    intervals.push(...local)
    offset += Math.max(0, observation.durationMs)
  }
  const overlap = intervals.length >= 2 ? computeOverlap(intervals) : null
  const spanStart = intervals.length > 0 ? Math.min(...intervals.map((item) => item.startedAt)) : 0
  const spanEnd = intervals.length > 0 ? Math.max(...intervals.map((item) => item.finishedAt)) : 0
  const span = Math.max(0, spanEnd - spanStart)
  const overlapRate = overlap && span > 0 ? Math.min(1, overlap.overlapMs / span) : null
  const failureReasons: Record<string, number> = {}
  for (const observation of observations) {
    if (observation.passed) continue
    for (const reason of observation.failureReasons ?? ['unknown']) {
      failureReasons[reason] = (failureReasons[reason] ?? 0) + 1
    }
  }
  const durationMs = observations.reduce((sum, item) => sum + item.durationMs, 0)
  const requestCount = observations.reduce((sum, item) => sum + item.requestCount, 0)
  const inputTokens = observations.reduce((sum, item) => sum + item.inputTokens, 0)
  const outputTokens = observations.reduce((sum, item) => sum + item.outputTokens, 0)
  const costCny = observations.reduce((sum, item) => sum + item.costCny, 0)
  const hasData = executed > 0 && input.dataSource !== 'not-run'
  return {
    configId: input.config.id,
    label: input.config.label,
    executedTasks: executed,
    passedTasks: passed,
    passRate: hasData ? passed / executed : null,
    durationMs: hasData ? durationMs : 0,
    requestCount: hasData ? requestCount : 0,
    inputTokens: hasData ? inputTokens : 0,
    outputTokens: hasData ? outputTokens : 0,
    costCny: hasData ? Math.round(costCny * 1_000_000) / 1_000_000 : 0,
    overlapRate: hasData ? overlapRate : null,
    maxConcurrency: hasData ? overlap?.maxConcurrency ?? 0 : 0,
    childDeliveryCount: childDeliveries.length,
    effectiveChildDeliveryCount: effective,
    childDeliveryRate: childDeliveries.length > 0 ? effective / childDeliveries.length : null,
    failureReasons,
    avgCostPerSuccessCny: hasData && passed > 0 ? Math.round((costCny / passed) * 1_000_000) / 1_000_000 : null,
    avgDurationPerSuccessMs: hasData && passed > 0 ? Math.round(durationMs / passed) : null,
    dataSource: hasData ? input.dataSource : 'not-run',
  }
}

export function buildComparisonSummary(input: {
  model?: string | null
  dataSource: 'real-model' | 'mock-provider' | 'not-run'
  observationsByConfig: Partial<Record<AgentConfig['id'], ComparisonObservation[]>>
}): ComparisonSummary {
  const configs = AGENT_CONFIGS.map((config) =>
    summarizeComparison({
      config,
      model: input.model ?? null,
      dataSource: input.dataSource,
      observations: input.observationsByConfig[config.id] ?? [],
    }),
  )
  const anyData = configs.some((item) => item.dataSource !== 'not-run')
  const realModelStatus =
    input.dataSource === 'real-model' && anyData ? 'RUN' : 'NOT RUN'
  return {
    generatedAt: new Date().toISOString(),
    model: input.model ?? null,
    dataSource: anyData ? input.dataSource : 'not-run',
    realModelStatus,
    configs,
    design: COMPARISON_DESIGN,
    notes: [
      'mock-provider 数据只用于验证比较框架与指标口径，不代表真实模型多 Agent 效率。',
      '真实模型对照需单独授权并保持相同费用上限；当前未获授权时真实对比指标为 NOT RUN。',
    ],
  }
}
