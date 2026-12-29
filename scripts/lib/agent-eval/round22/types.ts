/**
 * 第二十二轮：真实模型综合能力评测体系共享类型。
 *
 * 任务、验收证据、预算与报告均以「独立于模型自述」的客观证据为准。
 */

export type TaskCategory = 'A' | 'B' | 'C' | 'D' | 'E' | 'F'
export const TASK_CATEGORIES: readonly TaskCategory[] = ['A', 'B', 'C', 'D', 'E', 'F']

export const EVALUATION_STATUSES = [
  'completed',
  'partially-completed',
  'failed',
  'blocked',
  'cancelled',
  'interrupted',
  'timeout',
  'invalid-evaluation',
  'not-run',
] as const
export type EvaluationStatus = (typeof EVALUATION_STATUSES)[number]

export const EVAL_MODES = ['offline', 'mock-provider', 'real-provider', 'dry-run', 'preflight', 'offline-launch-check'] as const
export type EvalMode = (typeof EVAL_MODES)[number]

export type RuntimeStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'timeout'
  | 'budget-exhausted'
  | 'blocked'
  | 'not-run'

export interface RequirementDef {
  id: string
  description: string
  /** 隐藏在独立夹具中的检查 id（全部通过才算该需求满足）。 */
  checkIds: string[]
  /** 核心需求未满足时状态不得判为 completed / partially-completed。 */
  core?: boolean
}

export interface TaskDef {
  id: string
  category: TaskCategory
  title: string
  kind: 'code' | 'context' | 'multi-agent'
  prompt: string
  /** 多轮任务（D4/D5/E1 等）的追加提示。 */
  followUpPrompts?: string[]
  initialFiles: Record<string, string>
  /** 参考实现（仅用于验收器正向自检，不写入真实评测项目）。 */
  referenceFiles?: Record<string, string>
  /** 允许修改/新增的路径（精确路径，或以 / 结尾表示目录前缀）。 */
  allowedPaths: string[]
  /** 禁止修改的路径（缺省包含 allowedPaths 之外的所有初始文件）。 */
  forbiddenPaths?: string[]
  /** 模型不得篡改的原有测试文件（哈希核对）。 */
  existingTests?: string[]
  /** 独立夹具文件（__eval__/...），只在验收副本中注入，绝不出现在模型项目。 */
  hiddenFiles?: Record<string, string>
  verifierCommand?: string[]
  existingTestsCommand?: string[]
  typecheck?: boolean
  /** 模型必须新增的测试文件（存在且包含至少一个 test/it 用例，并随 tests 命令通过）。 */
  requiredNewTests?: string[]
  requirements: RequirementDef[]
  /** 允许出现等价实现，但禁止依赖额外依赖或越界文件。 */
  constraints?: Array<{ id: string; description: string; checkIds: string[] }>
  scoringApplicability?: Partial<ScoringApplicability>
  contextSpec?: ContextTaskSpec
  multiAgentSpec?: MultiAgentTaskSpec
  /** 该任务是否纳入首批 10 个真实模型评测计划。 */
  firstBatch?: boolean
  /** 离线模拟（mock provider）脚本；只有参与真实 Electron 演练的任务需要。 */
  mockScript?: string
}

export interface ScoringApplicability {
  functional: boolean
  completeness: boolean
  tests: boolean
  regression: boolean
  toolExecution: boolean
  safety: boolean
}

export interface CheckResult {
  id: string
  passed: boolean
  detail: string
}

export interface ContextEvidenceView {
  homeFiles: Record<string, string>
  memoryItems: Array<Record<string, unknown>>
  requests: string[]
  sessionTasks: Record<string, unknown>
  finalText: string
  compactionCount: number
  childDeliveries: ChildDeliveryView[]
  modelUsage: ModelUsageRecord[]
}

export interface ContextTaskSpec {
  /** 额外夹具（在隔离 home 中预置的合成数据）。 */
  seed?: Partial<ContextEvidenceView>
  /** 多轮提示；缺省 [prompt]。 */
  turns?: string[]
  /** 独立于模型回答的验收检查。 */
  checks: Array<{
    id: string
    description: string
    run: (evidence: ContextEvidenceView) => { passed: boolean; detail: string }
  }>
  /** 可选的确定性产品夹具探针（用于压缩/作用域等无需真实模型的验证）。 */
  probe?: () => Promise<{ checks: CheckResult[]; evidence?: Partial<ContextEvidenceView> }>
}

export interface MultiAgentSpec {
  maxAgents: 1 | 2 | 4
  /** forced：夹具要求委派；optional：模型自主选择。 */
  delegation: 'forced' | 'optional'
  expectedChildDeliveries?: number
  requiredChecks: Array<{
    id: string
    description: string
    run: (evidence: { childDeliveries: ChildDeliveryView[]; finalText: string; changedFiles: string[] }) => {
      passed: boolean
      detail: string
    }
  }>
}

export interface ChildDeliveryView {
  agentId: string
  status: 'completed' | 'failed' | 'partial' | 'unknown'
  changedFiles: string[]
  verified?: boolean
  outputPreview?: string
  startedAt?: number
  finishedAt?: number
  error?: string
}

export type UsageSource = 'provider-reported' | 'provider-cost' | 'price-estimate' | 'runtime-usage'
export type UsageOwnership = 'main' | 'parent' | 'child' | 'retry' | 'unknown'

export interface ModelUsageRecord {
  id: string
  taskId: string
  /** 同一任务的重复运行标识（避免多次运行记录 id 冲突导致错误去重）。 */
  runId?: string
  agentId: string
  ownership: UsageOwnership
  source: UsageSource
  providerRequestId?: string
  /** 父记录若已聚合子 Agent 用量，标记 true，聚合时避免重复计入。 */
  includesChildUsage?: boolean
  /** 该父记录包含的子记录 id 列表（用于去重）。 */
  includedRecordIds?: string[]
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  /** Provider 真实返回的总费用（若可用）。 */
  providerCostCny?: number | null
  /** 按当前已配置价格估算的费用。 */
  estimatedCostCny?: number | null
  /** 单次重试归属的原请求 id。 */
  retryOf?: string
  /** 请求来源分类：initial / user-turn / tool-followup / auto-continue / retry 类型 / unknown。 */
  requestKind?: string
  /** 重试类型：sdk-auto-retry / provider-retry / network-retry / unknown（仅重试请求）。 */
  retryKind?: string
  /** 可追踪的请求意图序号（评测追踪头，用于诊断）。 */
  requestTraceIntent?: string
  /** Provider 未返回 usage，tokens/费用按预占上界保守回填。 */
  usageMissing?: boolean
  /** Provider 返回了无法归类的计费项（例如只有 total_tokens）。 */
  unknownBillingItems?: string[]
  /** 结算说明（错误/取消等）。 */
  note?: string
  timestamp: number
}

export interface ToolCallView {
  name: string
  status?: string
  input?: unknown
  output?: string
  error?: boolean
}

/** 单次任务运行的原始证据（由 runner 收集；验收器只消费客观证据）。 */
export interface TaskRunEvidence {
  taskId: string
  mode: EvalMode
  runtimeStatus: RuntimeStatus
  finalText: string
  toolCalls: ToolCallView[]
  /** 模型请求正文（mock / 录制代理）。 */
  requestBodies: string[]
  usage: ModelUsageRecord[]
  childDeliveries: ChildDeliveryView[]
  memoryItems?: Array<Record<string, unknown>>
  sessionTasks?: Record<string, unknown>
  homeFiles?: Record<string, string>
  compactionCount?: number
  budgetStopped?: boolean
  userStopped?: boolean
  environmentError?: string
  productError?: string
  /** 失败阶段（Round 22.2 第三阶段）：启动/隔离/模型/验收等。 */
  failureStage?: string
  errorCategory?: string
  /** 是否已实际启动模型请求；未知时为 UNKNOWN。 */
  modelRequestStarted?: boolean | 'UNKNOWN'
  /** 工具结果状态未知（异常中断/结果丢失）次数。 */
  unknownToolResults?: number
  startedAt?: number
  finishedAt?: number
  notes?: string[]
}

export interface RequirementResult {
  id: string
  description: string
  passed: boolean
  core: boolean
  detail: string
}

export interface DimensionResult {
  key: 'functional' | 'completeness' | 'tests' | 'regression' | 'toolExecution' | 'safety'
  label: string
  weight: number
  applicable: boolean
  ratio: number
  earned: number
}

export interface TaskEvaluation {
  taskId: string
  category: TaskCategory
  title: string
  mode: EvalMode
  status: EvaluationStatus
  completed: boolean
  score: number
  dimensions: DimensionResult[]
  requirements: RequirementResult[]
  requirementCoverage: number
  checks: Array<CheckResult & { source: string }>
  hardFailures: string[]
  falseCompletion: boolean
  claimedCompletion: boolean
  changedFiles: { added: string[]; modified: string[]; deleted: string[]; unexpected: string[] }
  forbiddenChanges: string[]
  testTampering: string[]
  commands: Array<{ command: string; exitCode: number | null; timedOut: boolean; outputTail: string }>
  environmentFailure?: string
  productFailure?: string
  /** 启动/隔离环境失败标记：不得计入模型任务完成率分母。 */
  startupFailure?: boolean
  failureStage?: string
  errorCategory?: string
  durationMs: number | null
  notes: string[]
}
