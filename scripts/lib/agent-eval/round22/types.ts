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
  multiAgentSpec?: MultiAgentSpec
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

/** 费用金额的货币/计量单位（订阅额度不直接折算为人民币，除非另有已确认等价成本）。 */
export type CostCurrency = 'CNY' | 'USD' | 'SUBSCRIPTION_ALLOWANCE' | 'UNKNOWN'
/** 费用来源类型：严格区分实际报告、标价成本、订阅额度、本地估算、预占与结算。 */
export type CostSourceType =
  | 'provider-reported'
  | 'provider-list-price'
  | 'subscription-allowance'
  | 'local-price-estimate'
  | 'budget-reservation'
  | 'budget-settlement'
export type CostConfidence = 'verified' | 'documented' | 'inferred' | 'unverified'

export interface UsageCostReport {
  /** 原始字段路径（例如 usage.opencode.list_cost / usage.cost_cny）。 */
  field: string
  amount: number
  currency: CostCurrency
  source: CostSourceType
  /** 单位说明（例如 USD/request list price、CNY/request 等）。 */
  unit: string
  confidence: CostConfidence
  /** 适用渠道（Provider 扩展字段必须标注适用范围）。 */
  channelScope?: string
  note?: string
}

export interface UsageAllowanceInfo {
  field: string
  amount: number | null
  /** 订阅额度消耗（不直接视作人民币金额）。 */
  consumed: boolean
  unit: 'UNKNOWN' | 'USD-equivalent'
  confidence: CostConfidence
  channelScope?: string
  note?: string
}

export interface UnknownBillingDiagnostic {
  /** 字段路径（例如 usage.opencode.billing_source）。 */
  path: string
  /** 数据类型（number/string/object/array/boolean/null/undefined）。 */
  valueType: string
  /** 仅当值是有限数值时保留的安全数值（计量数据，不含字符串/正文/凭据），用于离线复现。 */
  numericValue?: number
  /** 对应的 unknownBillingItems 标记（保持旧口径兼容）。 */
  marker: string
  /** 分类（未知潜在计费 / 已知字段异常结构 / 冲突 / 货币未知 / 计量缺失）。 */
  category:
    | 'standard-token-metering'
    | 'cost-amount'
    | 'subscription-allowance'
    | 'cache-metering'
    | 'reasoning-token'
    | 'confirmed-non-billing-metadata'
    | 'unknown-potentially-billing'
    | 'field-conflict'
    | 'unknown-currency'
    | 'metering'
  /** 拦截依据（为什么判定不能放行）。 */
  basis: string
  /** 协议版本/来源范围（例如 opencode-go@rev2）。 */
  schemaScope?: string
}

export interface UsageCostInfo {
  reports: UsageCostReport[]
  allowance?: UsageAllowanceInfo
  billingModeHint?: 'subscription' | 'payg' | 'unknown'
  providerReportedZero?: boolean
  conflicts?: string[]
  unknownBillingDiagnostics?: UnknownBillingDiagnostic[]
}

export type BillingMode = 'subscription' | 'payg' | 'auto' | 'unknown'

export type FailureClassification =
  | 'model-failure'
  | 'product-failure'
  | 'eval-infrastructure-failure'
  | 'provider-protocol-incompatible'
  | 'budget-aborted'
  | 'provider-transport-failure'
  | 'user-cancelled'
  | 'none'

export type CostBasis = CostSourceType | 'unknown'

export interface RequestToolExecutionDiagnostic {
  name: string
  success: boolean | 'UNKNOWN'
  durationMs: number | null
  status?: string
  /** 工具执行失败时的退出码（若有）。 */
  exitCode?: number | null
  /** 脱敏后的错误码/分类（例如 SANDBOX_UNAVAILABLE、SHELL_EXIT）。 */
  errorCode?: string
  /** 脱敏后的错误摘要（不含凭据与完整正文；过长时保留头尾，尾部优先保留错误信息）。 */
  errorSummary?: string
  /** 失败命令的脱敏类别（如 directory-listing / test-run / compound），不保存完整命令正文。 */
  commandCategory?: string
  /** 失败命令的首个可执行文件名（仅安全字符；无法判定时为 UNKNOWN）。 */
  commandExecutable?: string
  /** 命令是否包含管道或逻辑连接（`|`、`;`、`&&`、`||`）。 */
  compoundCommand?: boolean
  /** 从合并输出中提取的疑似 stderr/错误摘要（脱敏）。 */
  stderrSummary?: string
  /** 工具结果是否在落盘前已被截断。 */
  outputTruncated?: boolean
  /** 是否超时 / 被取消 / 终止信号（来自结构化执行事实）。 */
  timedOut?: boolean
  cancelled?: boolean
  terminationSignal?: string | null
  /** 诊断证据完整度：complete=命令类别/退出码/stderr 均可得；partial=存在截断或缺少命令；insufficient=无法归因。 */
  evidenceCompleteness?: 'complete' | 'partial' | 'insufficient'
  /** 归因：环境（宿主沙箱等）/工作区边界/模型参数/命令执行结果/产品/未知。 */
  failureAttribution?:
    | 'host-environment'
    | 'workspace-boundary'
    | 'model-tool-argument'
    | 'execution-result'
    | 'product'
    | 'unknown'
}

/** 单次模型请求的脱敏诊断记录（不包含请求头、凭据、完整正文或思维链）。 */
export interface RequestDiagnostic {
  requestId: string
  localRequestId: string
  /** 批次/任务范围内的唯一请求键（避免跨任务 localRequestId 冲突覆盖）。 */
  scopedRequestId?: string
  sequence: number
  taskId?: string
  runId?: string
  requestKind: string
  retryKind?: string
  requestType?: string
  startedAt: number
  /** 本次请求实际暴露给模型的工具声明数量（0 表示未声明工具）。 */
  exposedToolCount?: number
  /** 本次请求体是否包含非空工具声明（脱敏后仅记录布尔与数量，不记录 schema 原文）。 */
  toolDeclarationsIncluded?: boolean
  /** 工具声明 schema 的本地 Token 估算（与上下文组成同一保守估算器）。 */
  toolSchemaEstimatedTokens?: number
  /** 运行时预算感知：本次请求是否处于 final-answer-only 阶段。 */
  finalAnswerOnly?: boolean
  /** 运行时是否在本次请求发送前移除工具声明。 */
  toolsWithheld?: boolean
  /** 发起本次请求时任务剩余请求次数（含本次）；缺失表示未知。 */
  remainingRequests?: number | null
  /** 预算闸门发送前对该请求输入/输出 Token 的保守预占估算（用于核对预占是否过度保守）。 */
  estimatedInputTokens?: number | null
  estimatedOutputTokens?: number | null
  completedAt?: number
  firstTokenLatencyMs?: number | null
  durationMs?: number | null
  inputTokens?: number | null
  outputTokens?: number | null
  reasoningTokens?: number | null
  cacheReadTokens?: number | null
  cacheWriteTokens?: number | null
  costSource?: CostSourceType | 'unknown'
  costCurrency?: CostCurrency
  costAmount?: number | null
  costCny?: number | null
  localEstimatedCostCny?: number | null
  cacheWrite5mTokens?: number | null
  cacheWrite1hTokens?: number | null
  /** 已注册/未知安全数值计量字段的脱敏观测值（字段路径 → 有限数值），用于离线复现。 */
  meteringValues?: Record<string, number>
  providerListCost?: UsageCostReport | null
  subscriptionAllowance?: UsageAllowanceInfo | null
  budgetReservationCny?: number | null
  budgetSettlementCny?: number | null
  budgetOutcome?: string
  upstreamStatus?: number | null
  finishReason?: string | null
  toolCallNames?: string[]
  toolExecutions?: RequestToolExecutionDiagnostic[]
  followupRejected?: boolean
  rejectionReason?: string
  rejectionRule?: string
  outcome?: string
  /** Round 23.7：终止阶段/消费/关闭原因的结构化证据（不改变原始 outcome）。 */
  termination?: RequestTerminationEvidence
  error?: string
  unknownBillingItems?: string[]
  unknownBillingDiagnostics?: UnknownBillingDiagnostic[]
  notes?: string[]
}

export interface ContextCompositionBreakdown {
  systemPrompt: number | 'UNKNOWN'
  toolDefinitions: number | 'UNKNOWN'
  projectRules: number | 'UNKNOWN'
  agentsMd: number | 'UNKNOWN'
  skillInstructions: number | 'UNKNOWN'
  longTermMemory: number | 'UNKNOWN'
  historyMessages: number | 'UNKNOWN'
  userOriginalTask: number | 'UNKNOWN'
  otherFramework: number | 'UNKNOWN'
}

export interface ContextCompositionAnalysis {
  source: string
  requestIndex: number
  protocol: string
  providerReportedInputTokens: number | 'UNKNOWN'
  localEstimatedInputTokens: number | 'UNKNOWN'
  localBreakdown: ContextCompositionBreakdown
  differenceProviderMinusLocal: number | 'UNKNOWN'
  method: string
  notes: string[]
}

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
  /** 缓存写 TTL 分项（5m/1h）；与 cacheWriteTokens 不重复计费。 */
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
  reasoningTokens?: number
  /** 安全数值计量字段的脱敏观测值（不包含字符串/正文/凭据）。 */
  meteringValues?: Record<string, number>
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
  /** 未知/异常计费字段的脱敏结构化诊断（路径/类型/拦截依据）。 */
  unknownBillingDiagnostics?: UnknownBillingDiagnostic[]
  /** 结算说明（错误/取消等）。 */
  note?: string
  /** 结构化费用来源/单位/订阅额度信息（Round 22.2 第五阶段）。 */
  costInfo?: UsageCostInfo
  /** 实际用于预算判定的费用基础。 */
  costBasis?: CostBasis
  /** 结算模式（订阅 / 按量）标记。 */
  billingMode?: 'subscription' | 'payg' | 'unknown'
  /** Provider 报告费用的货币/折算明细。 */
  providerListCostCny?: number | null
  subscriptionAllowanceConsumed?: boolean
  providerReportedZeroCost?: boolean
  timestamp: number
}

export interface ToolCallView {
  name: string
  status?: string
  input?: unknown
  output?: string
  error?: boolean
  durationMs?: number
  execution?: {
    exitCode: number | null
    terminationSignal: string | null
    timedOut: boolean
    cancelled: boolean
  }
  verification?: ToolVerificationEvidence
}

/** 单次任务运行的原始证据（由 runner 收集；验收器只消费客观证据）。 */
export interface FinalAssistantEvidence {
  /** Provider finish_reason（stop / tool_calls / length / error ...）。 */
  finishReason?: string
  /** 最后一条 assistant 是否包含工具调用。 */
  hasToolCalls?: boolean
  /** 最后一条 assistant 是否包含可见文本。 */
  hasText?: boolean
  /** 最后一条 assistant 的请求结果（completed / rejected-before-upstream / error ...）。 */
  outcome?: string
  /** 仅当最后一条 assistant 是无工具调用的正常最终答复时为 true。 */
  isFinalAnswer?: boolean
  /** 最后一条 assistant 的停止原因（若可得）。 */
  stopReason?: string
  /** Round 23.7：终止分类及证据依据（与 finish_reason 单信号解耦）。 */
  terminationClassification?: TerminationClassification
  conflictResolved?: boolean
  terminationBasis?: string[]
}

export type SelfVerificationOutcome = 'passed' | 'failed' | 'unknown' | 'not-attempted'

export interface VerificationEvidenceSummary {
  fileWriteEvidence: boolean
  bashFileWriteEvidence: boolean
  testExecutionEvidence: boolean
  typecheckEvidence: boolean
  independentAcceptanceEvidence: boolean
  selfVerificationOutcome: SelfVerificationOutcome
  testOutcome: 'passed' | 'failed' | 'unknown' | 'not-run'
  typecheckOutcome: 'passed' | 'failed' | 'unknown' | 'not-run'
}

export interface DeliverableEvidenceItem {
  path: string
  note?: string
  source?: 'model' | 'host'
}

export type TerminationClassification =
  | 'normal-completed'
  | 'normal-post-consumption-close'
  | 'user-cancelled'
  | 'network-interrupted'
  | 'budget-interrupted'
  | 'provider-error'
  | 'host-exit'
  | 'conflict-unknown'
  | 'unknown'

export interface RequestTerminationEvidence {
  /** 终止发生时响应流所处阶段。 */
  phase: 'before-upstream' | 'before-headers' | 'streaming' | 'after-terminal' | 'after-end' | 'unknown'
  /** 上游是否已经给出正常终止信号（finish_reason / [DONE] / 完整 JSON）。 */
  terminalEventSeen: boolean
  doneMarkerSeen: boolean
  finishReasonObserved?: string | null
  toolCallsObserved?: number
  textObserved?: boolean
  upstreamFinished: boolean
  consumerClosed?: boolean
  closeCause:
    | 'upstream-end'
    | 'client-abort'
    | 'stream-cancel'
    | 'proxy-stop'
    | 'upstream-error'
    | 'provider-http-error'
    | 'budget-rejected'
    | 'none'
    | 'unknown'
  bytesForwarded?: number
  usageCaptured?: boolean
  /** 结构化的原始代理结果（用于冲突核对，不改写代理原始 outcome）。 */
  proxyOutcome?: string
}

export interface ToolVerificationSegment {
  category: 'file-write' | 'test' | 'typecheck' | 'build' | 'lint' | 'other'
  outcome: 'passed' | 'failed' | 'unknown'
  basis: 'tool-exit-code' | 'shell-status-marker' | 'and-chain' | 'test-runner-summary' | 'unknown'
}

export interface ToolVerificationEvidence {
  source: 'write' | 'edit' | 'bash' | 'shell_run'
  hasFileWrite: boolean
  fileWriteTargets: string[]
  hasTestExecution: boolean
  hasTypecheck: boolean
  testOutcome: 'passed' | 'failed' | 'unknown' | 'not-run'
  typecheckOutcome: 'passed' | 'failed' | 'unknown' | 'not-run'
  overallOutcome: 'passed' | 'failed' | 'unknown'
  verificationAfterLastWrite: boolean
  segments: ToolVerificationSegment[]
  /** 输入命令摘要曾因兼容旧记录而被截断，不能据此推断被截断部分。 */
  truncatedSummary?: boolean
}

export type CompletionClassification =
  | 'normal-completed'
  | 'false-completion'
  | 'code-completed-final-answer-missing'
  | 'verification-incomplete'
  | 'user-cancelled'
  | 'budget-interrupted'
  | 'provider-interrupted'
  | 'infrastructure-interrupted'
  | 'incomplete'

export interface TaskRunEvidence {
  taskId: string
  mode: EvalMode
  runtimeStatus: RuntimeStatus
  finalText: string
  /** 最终 assistant 文本是否已经持久化到会话记录（消息持久化证据）。 */
  finalMessagePersisted?: boolean
  toolCalls: ToolCallView[]
  /** 本轮交付物（来自 turn 记录：模型 present 声明与宿主确定性识别）。 */
  deliverables?: DeliverableEvidenceItem[]
  /** 最后一条 assistant 消息的结构化终态证据（优先于 finalText 非空判断）。 */
  lastAssistant?: FinalAssistantEvidence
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
  /** 工具执行证据完整性（Round 22.2 第五阶段）：缺失时不得默认工具成功率 0%。 */
  toolExecutionEvidence?: 'complete' | 'incomplete' | 'missing'
  /** 每次模型请求的脱敏诊断。 */
  requestDiagnostics?: RequestDiagnostic[]
  /** 首次请求上下文组成分析。 */
  contextComposition?: ContextCompositionAnalysis
  /** 预算停止码与原因（用于失败分类）。 */
  budgetStopCode?: string
  budgetStopReason?: string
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

export interface MultiAgentSummary {
  /** 委派是否实际发生（至少 1 个子交付记录）。 */
  delegationOccurred: boolean
  childDeliveryCount: number
  parentAgentRequests: number
  childAgentRequests: number
  /** 父子费用分别统计（本地估算口径，基于 usage 记录；未知时 null）。 */
  parentCostCny: number | null
  childCostCny: number | null
  costBasis: 'local-estimated-usage-records' | 'unavailable'
  /** 子 Agent 并行等待窗口（最早开始到最晚结束）与子任务累计耗时。 */
  childWaitTimeMs: number | null
  childTotalDurationMs: number | null
  /** 子交付改动文件中重复路径占比；无改动文件时为 null。 */
  duplicateWorkRatio: number | null
  /** 最终结果整合质量：complete / partial / failed / not-applicable。 */
  resultIntegrationQuality: 'complete' | 'partial' | 'failed' | 'not-applicable'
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
  /** 失败分类：区分模型/产品/基础设施/Provider 协议/预算中止。 */
  failureClassification?: FailureClassification
  /** 是否属于有效模型能力样本（blocked/预算/协议/基础设施失败为 false）。 */
  countsAsValidCapabilitySample?: boolean
  /** 是否被预算闸门中止。 */
  budgetAborted?: boolean
  /** 工具执行证据完整性；缺失时工具成功率记 UNKNOWN。 */
  toolExecutionEvidence?: 'complete' | 'incomplete' | 'missing'
  /** 工具失败证据（工具名/错误码/退出码/脱敏摘要/归因），保留原始证据不丢。 */
  toolFailureEvidence?: RequestToolExecutionDiagnostic[]
  /** 是否已产生真实代码修改（工作区快照或成功写工具证据）。 */
  codeChangesCompleted?: boolean
  /** 独立代码功能验收是否通过（全部验收检查通过）。 */
  functionalAcceptancePassed?: boolean
  /** Agent 是否在最后修改后实际运行过成功验证命令（非模型自述）。 */
  agentSelfVerified?: boolean
  /** 最后一条 assistant 消息是否为正常完成的最终答复（结合工具调用/finish_reason/中断）。 */
  agentFinalAnswerCompleted?: boolean
  /** 模型是否通过 present 主动声明交付物。 */
  deliverablesDeclared?: boolean
  /** 宿主是否根据真实改动确定了交付物。 */
  deliverablesHostIdentified?: boolean
  /** 交付物是否已声明或由宿主识别。 */
  deliverablesRecorded?: boolean
  /** 宿主识别交付物数量（去重路径数）。 */
  deliverablesHostCount?: number
  /** 最终答复是否有正常终止证据（无工具调用/正常结束原因/非中断）。 */
  finalAnswerNormalTermination?: boolean
  /** Round 23.7：自主验证三态（与独立功能验收分离）。 */
  agentSelfVerificationOutcome?: SelfVerificationOutcome
  /** Round 23.7：结构化验证证据拆分。 */
  verificationEvidence?: VerificationEvidenceSummary
  /** Round 23.9：自主验证独立维度（真实评测输入，供统计口径直接消费）。 */
  verificationAttempted?: boolean
  verificationExecuted?: boolean | 'unknown'
  verificationPassed?: boolean | 'unknown' | 'not-applicable'
  verificationFailed?: boolean | 'unknown' | 'not-applicable'
  verificationCoverage?: 'none' | 'partial' | 'full' | 'unknown' | 'not-applicable'
  verificationEvidenceConfidence?: 'high' | 'medium' | 'low' | 'unknown'
  /** 非文件任务（如项目记忆问答）文件交付物不适用：不因无文件交付物扣分。 */
  deliverableApplicable?: boolean
  /** Round 23.7：多信号终止分类与依据。 */
  terminationClassification?: TerminationClassification
  terminationEvidenceBasis?: string[]
  /** 模型请求是否正常终止（不含最终答复是否完整的判断）。 */
  modelNormalTermination?: boolean
  /** 逐工具调用统计（供“按调用次数”工具成功率分母使用）。 */
  toolCallCounts?: {
    total: number
    succeeded: number
    failed: number
    unknown: number
  }
  /** 完成任务判定分类（区分虚假完成/未收尾/验证未完成/取消/预算/基础设施/正常）。 */
  completionClassification?: CompletionClassification
  /** 整体任务状态（与 status 相同；保留 blocked 等原始结论）。 */
  overallStatus?: EvaluationStatus
  /** 多 Agent 任务额外记录（仅 multiAgentSpec 任务输出）。 */
  multiAgentSummary?: MultiAgentSummary
  durationMs: number | null
  notes: string[]
}
