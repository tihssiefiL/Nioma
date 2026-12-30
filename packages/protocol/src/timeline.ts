/**
 * 「执行详情」协议：按轮次采集的 Agent 执行时间线、模型请求详情、
 * 提示词来源分析与相邻请求差异。
 *
 * 正式用户与开发模式共用同一份协议。所有类型都是可丢弃的诊断视图，渲染层
 * 不能依赖它们反向影响正常对话、工具执行或审批；详细记录的采集与落盘由
 * 设置中的「执行记录」控制，并遵循最小化采集与本地加密存储。
 */

import type { TurnStatus, Usage } from './runtime'

export type TimelineOmissionReason =
  | 'not_recorded'
  | 'request_body_disabled'
  | 'response_body_disabled'
  | 'tool_details_disabled'
  | 'purged'
  | 'expired'
  | 'deleted'
  | 'cleared'
  | 'evicted'
  | 'storage_limit'
  | 'size_limit'
  | 'protected_unavailable'
  | 'protected_locked'
  | 'corrupt'
  | 'missing'
  | 'store_unavailable'
  | 'store_incompatible'

export type TimelineBodyState = 'recorded' | 'not_recorded' | 'purged' | 'unavailable' | 'omitted'

export type TimelineEventKind =
  | 'user_input'
  | 'context_build'
  | 'system_prompt'
  | 'model_request'
  | 'thinking'
  | 'model_response'
  | 'tool_call'
  | 'file_change'
  | 'compaction'
  | 'interaction'
  | 'retry'
  | 'error'
  | 'cancel'
  | 'run_end'

export type TimelineEventStatus = 'running' | 'ok' | 'error' | 'stopped' | 'waiting' | 'info'

/** 时间线中的一条轻量事件；详细内容需要按 eventId 另行读取。 */
export interface TimelineEventSummary {
  id: string
  kind: TimelineEventKind
  label: string
  startedAt: number
  endedAt?: number
  durationMs?: number
  status: TimelineEventStatus
  summary: string
  requestId?: number
  toolCallId?: string
  interactionId?: string
  /** 同一时刻还有别的工具在运行：提示这是并行执行的一部分。 */
  parallel?: boolean
  hasDetail: boolean
  /** 详情因隐私设置或清理而未记录时的明确原因；不是错误。 */
  detailOmittedReason?: TimelineOmissionReason
}

export interface TimelineRunSummary {
  totalDurationMs: number
  /** 按类型合并重叠时间，工具耗时扣除交互等待。 */
  efficiency?: { modelMs: number; toolMs: number; interactionMs: number; loopWarnings: number; loopStopped: boolean }
  modelRequests: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  /** cacheRead / (input + cacheRead + cacheWrite)；无输入时为 null。 */
  cacheHitRate: number | null
  cost: NonNullable<Usage['billing']> | null
  status: TurnStatus
  startedAt: number
  finishedAt?: number
}

export type TimelineRequestStatus = 'pending' | 'ok' | 'error' | 'cancelled'

export interface TimelineRequestOverview {
  id: number
  at: number
  status: TimelineRequestStatus
  provider: string
  modelId: string
  durationMs?: number
  firstTokenMs?: number | null
  totalTokens?: number
  hasPayload: boolean
}

export interface TimelineRequestAttempt {
  at: number
  /** HTTP 状态码（若渠道有响应）。 */
  status?: number
  outcome: 'response' | 'error'
  durationMs?: number
}

export interface TimelineRequestUsage {
  input: number
  output: number
  reasoning?: number
  reasoningReported?: boolean
  cacheRead: number
  cacheWrite: number
  total: number
  /** 请求消息内工具调用参数与工具返回的 Token 估算（非渠道上报）。 */
  toolCallEstimate: number
  toolResultEstimate: number
  estimated: boolean
}

export interface TimelineRequestCost {
  source: 'reported' | 'official' | 'catalog'
  currency: 'CNY' | 'USD'
  amount: number
  upperBound?: number
}

export interface TimelineRequestResponse {
  text: string
  thinking: string
  toolCalls: Array<{ id: string; name: string; arguments: unknown }>
  stopReason?: string
  errorMessage?: string
  usage?: unknown
}

/** Round 24：脱敏的上下文来源用量（只含尺寸与来源标识，不含正文）。 */
export interface TimelineContextUsageEntry {
  source: string
  sourceId: string
  label: string
  characters: number
  utf8Bytes: number
  estimatedTokens: number
  characterMeasurement: 'exact-from-request-body'
  tokenMeasurement: 'conservative-estimate'
  stablePrefix: boolean
  compressible: boolean
  mustKeep: boolean
  duplicateInjection: boolean
  duplicateInjectionCount: number
  duplicateInjectionCharacters: number
  duplicateOf?: string
}

export interface TimelineContextUsage {
  schemaVersion: 1
  requestId?: number
  agentRole: 'main' | 'child'
  entries: TimelineContextUsageEntry[]
  totals: { characters: number; utf8Bytes: number; estimatedTokens: number }
  measurements: {
    characters: string
    utf8Bytes: string
    estimatedTokens: string
    providerInputTokens: string
    localTokenizer: string
    note: string
  }
  providerUsage: {
    inputTokens: number | null
    cacheReadTokens: number | null
    cacheWriteTokens: number | null
  }
  stablePrefix: { characters: number; estimatedTokens: number; entryIds: string[] }
  duplicates: {
    count: number
    characters: number
    estimatedTokens: number
    items: Array<{ sourceId: string; duplicateOf: string; characters: number; estimatedTokens: number }>
  }
  unclassifiedCharacters: number
  notObserved: string[]
  redaction: { contentStored: false }
}

export interface TimelineRequestMeta {
  id: number
  provider: string
  modelId: string
  channelLabel?: string
  at: number
  endedAt?: number
  status: TimelineRequestStatus
  durationMs?: number
  firstTokenMs?: number | null
  generationMs?: number | null
  outputTokensPerSecond?: number | null
  usage?: TimelineRequestUsage
  context?: { tokens: number | null; window: number; percent: number | null }
  cost?: TimelineRequestCost | null
  params: Record<string, unknown>
  payloadBytes?: number
  hasPayload: boolean
  payloadOmittedReason?: TimelineOmissionReason | string
  /** 响应正文是否已记录；未记录时 responseOmittedReason 说明原因。 */
  responseRecorded?: boolean
  responseOmittedReason?: TimelineOmissionReason
  error?: string
  attempts: TimelineRequestAttempt[]
  responseSummary?: string
  /** Round 24：本次请求的脱敏上下文组成观测（即使未开启请求正文记录也会计算）。 */
  contextUsage?: TimelineContextUsage
}

export type TimelineRequestView = 'meta' | 'messages' | 'tools' | 'params' | 'response' | 'raw' | 'sources'

export interface TimelinePromptBlock {
  label: string
  text: string
}

export interface TimelineRequestDetail {
  meta: TimelineRequestMeta
  view: TimelineRequestView
  text?: string
  blocks?: TimelinePromptBlock[]
  sources?: PromptSourceBreakdown
  truncated?: boolean
  /** 当前视图因未记录或已清理而缺失时给出的清晰原因。 */
  omittedReason?: TimelineOmissionReason
}

export type PromptSourceCategory =
  | 'nioma_base'
  | 'project_rules'
  | 'user_instructions'
  | 'memory'
  | 'project_context'
  | 'skills'
  | 'mcp_tools'
  | 'plugin'
  | 'expert_advice'
  | 'history'
  | 'tool_results'
  | 'user_input'
  | 'unknown'

export const PROMPT_SOURCE_LABELS: Record<PromptSourceCategory, string> = {
  nioma_base: 'Nioma 系统基础提示词',
  project_rules: 'AGENTS.md 等项目规则',
  user_instructions: '用户自定义指令',
  memory: '长期记忆',
  project_context: '项目上下文',
  skills: '技能指令',
  mcp_tools: 'MCP 与工具定义',
  plugin: '插件注入内容',
  expert_advice: '专家或顾问建议',
  history: '历史对话',
  tool_results: '工具返回结果',
  user_input: '当前用户输入',
  unknown: '未知来源',
}

export interface PromptSourceEntry {
  category: PromptSourceCategory
  /** 具体拆分项（例如“工具定义 · read”“项目规则 · AGENTS.md”）。 */
  label: string
  chars: number
  /** 按 ceil(chars/4) 估算，和 Pi 的字符估算保持一致；不是渠道 tokenizer 的精确值。 */
  estimatedTokens: number
  /** 占本次请求全部可统计字符的比例（0–1）。 */
  share: number
  /** 是否为精确字符统计（字符数来自实际请求体，恒为 true）。 */
  exactChars: true
}

export interface PromptSourceBreakdown {
  totalChars: number
  totalEstimatedTokens: number
  /** 渠道上报的输入 Token（含缓存读取/写入）；来源分布本身仍是估算。 */
  exactPromptTokens?: number
  entries: PromptSourceEntry[]
  unknownChars: number
  omittedMedia: number
  note: string
}

export interface TimelineDiffMessage {
  role: string
  label?: string
  preview: string
  chars: number
  estimatedTokens: number
}

export interface TimelineDiffChange {
  key: string
  beforeChars: number
  afterChars: number
  addedChars: number
  removedChars: number
  diff: string
}

export interface TimelineRequestDiff {
  from: number
  to: number
  messages: {
    added: TimelineDiffMessage[]
    removed: TimelineDiffMessage[]
    changed: Array<{
      label: string
      before: TimelineDiffMessage
      after: TimelineDiffMessage
      addedChars: number
      removedChars: number
    }>
  }
  systemPrompt: {
    changed: boolean
    beforeChars: number
    afterChars: number
    addedChars: number
    removedChars: number
    diff: string
  }
  tools: {
    added: Array<{ name: string; chars: number; estimatedTokens: number }>
    removed: Array<{ name: string; chars: number; estimatedTokens: number }>
    changed: TimelineDiffChange[]
  }
  params: {
    added: Array<{ key: string; value: string }>
    removed: Array<{ key: string; value: string }>
    changed: Array<{ key: string; before: string; after: string }>
  }
  contextTokens: { before: number | null; after: number | null; delta: number | null }
  cacheHitRate: { before: number | null; after: number | null; delta: number | null }
  /** 本次请求新增的全部内容及其 Token 估算。 */
  newContent: TimelineDiffMessage[]
  diffText: string
  truncated?: boolean
}

export interface TimelineEventSection {
  label: string
  text: string
  language?: 'text' | 'json' | 'diff'
  truncated?: boolean
}

export interface TimelineEventDetail {
  event: TimelineEventSummary
  sections: TimelineEventSection[]
  requestId?: number
  omittedReason?: TimelineOmissionReason
}

export interface ExecutionRecordInfo {
  /** 持久化数据结构版本。 */
  version: number
  /** 正文是否由系统安全存储保护（本地 AES-256-GCM，密钥经系统密钥环包装）。 */
  protectedAtRest: boolean
  /** 异常退出后从运行日志恢复。 */
  recovered?: boolean
  requestBodies: TimelineBodyState
  responseBodies: TimelineBodyState
  toolDetails: TimelineBodyState
  redactionEnabled: boolean
  note?: string
}

export interface ExecutionTimeline {
  sessionId: string
  runId: string
  status: TurnStatus
  startedAt: number
  finishedAt?: number
  durationMs?: number
  model?: { provider: string; modelId: string; channelLabel?: string }
  inputPreview?: string
  summary: TimelineRunSummary
  events: TimelineEventSummary[]
  requests: TimelineRequestOverview[]
  truncated?: boolean
  updatedAt: number
  record?: ExecutionRecordInfo
  /** 分页信息：仅返回当前窗口内的事件摘要。 */
  eventsTotal?: number
  eventsOffset?: number
  eventsLimit?: number
  eventsHasMore?: boolean
}

export type ExecutionRetentionDays = 1 | 3 | 7 | 14 | 30 | null

export interface ExecutionRecordSettings {
  /** 总开关：关闭后立即停止新的采集与写入，不影响历史清理。 */
  recordTimeline: boolean
  /** 保存模型请求正文（含系统提示词、历史消息、工具定义与工具输出）。 */
  saveRequestBodies: boolean
  /** 保存模型响应正文（含思考内容）。 */
  saveResponseBodies: boolean
  /** 保存工具详细输入输出与文件 diff、交互完整内容。 */
  saveToolDetails: boolean
  /** 自动隐藏敏感信息（认证凭据与媒体摘要始终强制隐藏）。 */
  redactSensitive: boolean
  /** 保留天数；null 表示永久保留。 */
  retentionDays: ExecutionRetentionDays
  /** 最大存储空间（字节）。 */
  maxStorageBytes: number
}

export interface ExecutionCapturePolicy {
  recordTimeline: boolean
  requestBodies: boolean
  responseBodies: boolean
  toolDetails: boolean
  redactSensitive: boolean
}

export const EXECUTION_RETENTION_DAYS = [1, 3, 7, 14, 30, null] as const
export const EXECUTION_STORAGE_PRESETS_MB = [100, 500, 1024, 2048] as const
export const MIN_EXECUTION_STORAGE_BYTES = 1 * 1024 * 1024
export const MAX_EXECUTION_STORAGE_BYTES = 50 * 1024 * 1024 * 1024
export const DEFAULT_EXECUTION_RECORD_SETTINGS: ExecutionRecordSettings = {
  recordTimeline: true,
  saveRequestBodies: false,
  saveResponseBodies: false,
  saveToolDetails: false,
  redactSensitive: true,
  retentionDays: 7,
  maxStorageBytes: 500 * 1024 * 1024,
}

/** 开发模式保留完整调试能力：默认采集所有详细内容（仍强制脱敏）。 */
export const DEV_EXECUTION_RECORD_SETTINGS: ExecutionRecordSettings = {
  ...DEFAULT_EXECUTION_RECORD_SETTINGS,
  saveRequestBodies: true,
  saveResponseBodies: true,
  saveToolDetails: true,
}

export function sanitizeExecutionRecordSettings(
  value: unknown,
  fallback: ExecutionRecordSettings = DEFAULT_EXECUTION_RECORD_SETTINGS,
): ExecutionRecordSettings {
  if (typeof value !== 'object' || value === null) return { ...fallback }
  const raw = value as Record<string, unknown>
  const bool = (key: keyof ExecutionRecordSettings, current: boolean): boolean =>
    typeof raw[key] === 'boolean' ? (raw[key] as boolean) : current
  let retention = fallback.retentionDays
  if (raw.retentionDays === null) retention = null
  else if (
    raw.retentionDays === 1 ||
    raw.retentionDays === 3 ||
    raw.retentionDays === 7 ||
    raw.retentionDays === 14 ||
    raw.retentionDays === 30
  ) {
    retention = raw.retentionDays
  }
  const rawStorage = raw.maxStorageBytes
  let maxStorageBytes = fallback.maxStorageBytes
  if (typeof rawStorage === 'number' && Number.isFinite(rawStorage)) {
    maxStorageBytes = Math.min(
      MAX_EXECUTION_STORAGE_BYTES,
      Math.max(MIN_EXECUTION_STORAGE_BYTES, Math.round(rawStorage)),
    )
  }
  const recordTimeline = bool('recordTimeline', fallback.recordTimeline)
  // 依赖关系：总开关关闭时详细采集开关不能单独生效；保留用户已选项，但
  // 有效策略由 capturePolicyFromSettings 统一收窄。
  return {
    recordTimeline,
    saveRequestBodies: bool('saveRequestBodies', fallback.saveRequestBodies),
    saveResponseBodies: bool('saveResponseBodies', fallback.saveResponseBodies),
    saveToolDetails: bool('saveToolDetails', fallback.saveToolDetails),
    redactSensitive: bool('redactSensitive', fallback.redactSensitive),
    retentionDays: retention,
    maxStorageBytes,
  }
}

export function capturePolicyFromSettings(
  settings: ExecutionRecordSettings,
): ExecutionCapturePolicy {
  const recordTimeline = settings.recordTimeline === true
  return {
    recordTimeline,
    requestBodies: recordTimeline && settings.saveRequestBodies === true,
    responseBodies: recordTimeline && settings.saveResponseBodies === true,
    toolDetails: recordTimeline && settings.saveToolDetails === true,
    redactSensitive: settings.redactSensitive !== false,
  }
}

export interface ExecutionRecordProtection {
  available: boolean
  backend: string
  reason?: string
}

export interface ExecutionRecordStats {
  bytesUsed: number
  recordCount: number
  oldestAt: number | null
  bodyBlobCount: number
  bodyBytes: number
  maxStorageBytes: number
  retentionDays: ExecutionRetentionDays
  protection: ExecutionRecordProtection
  schemaVersion: number
  readOnly?: boolean
  lastCleanupAt?: number
  lastError?: string
}

export interface ExecutionRecordListItem {
  sessionId: string
  runId: string
  projectId?: string
  startedAt: number
  finishedAt?: number
  status: TurnStatus
  durationMs?: number
  modelRequests: number
  toolCalls: number
  totalTokens: number
  cost?: TimelineRunSummary['cost']
  sizeBytes: number
  hasDetails: boolean
  recovered?: boolean
  record?: ExecutionRecordInfo
}

export interface ExecutionRecordQuery {
  sessionId?: string
  projectId?: string
  offset?: number
  limit?: number
}

export interface ExecutionRecordListResult {
  items: ExecutionRecordListItem[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
}

export interface ExecutionRecordStatus {
  sessionId: string
  runId: string
  exists: boolean
  reason?: TimelineOmissionReason
  at?: number
}

export interface ExecutionRecordExportOptions {
  format: 'markdown' | 'json'
  includeDetails: boolean
}

export interface ExecutionRecordExportResult {
  filename: string
  content: string
  bytes: number
}

export interface ExecutionRecordSettingsPatch {
  settings: Partial<ExecutionRecordSettings>
  /** 关闭详细采集时允许选择是否清理已有正文。 */
  purgeBodies?: boolean
}

/** 主进程 IPC 的请求形状：所有执行记录动作共用一个通道。 */
export type ExecutionTimelineIpcRequest =
  | {
      action: 'snapshot'
      sessionId: string
      runId?: string
      eventOffset?: number
      eventLimit?: number
    }
  | { action: 'event'; sessionId: string; runId: string; eventId: string }
  | {
      action: 'request'
      sessionId: string
      runId: string
      requestId: number
      view?: TimelineRequestView
    }
  | { action: 'diff'; sessionId: string; runId: string; fromRequestId: number; toRequestId: number }
  | { action: 'status'; sessionId: string; runId: string }
  | { action: 'list'; query?: ExecutionRecordQuery }
  | { action: 'settings' }
  | { action: 'set-settings'; input: ExecutionRecordSettingsPatch }
  | { action: 'stats' }
  | { action: 'cleanup' }
  | { action: 'clear-bodies' }
  | { action: 'clear-all' }
  | { action: 'delete-run'; sessionId: string; runId: string }
  | {
      action: 'export'
      sessionId: string
      runId: string
      options: ExecutionRecordExportOptions
    }
  | {
      action: 'save-export'
      sessionId: string
      runId: string
      options: ExecutionRecordExportOptions
    }

/** 运行时 → 主进程的执行记录增量传输（独立于 RuntimeEvent，不进轮询队列）。 */
export interface TimelineRunHeaderDelta {
  status: TurnStatus
  startedAt: number
  finishedAt?: number
  durationMs?: number
  model?: { provider: string; modelId: string; channelLabel?: string }
  inputPreview?: string
  summary: TimelineRunSummary
  truncated?: boolean
  record: ExecutionRecordInfo
}

export type TimelineStoredDetail =
  | { kind: 'sections'; sections: TimelineEventSection[] }
  | { kind: 'request'; requestId: number; view: 'request' | 'sources' | 'thinking' | 'response' }

export interface TimelineEventDelta {
  summary: TimelineEventSummary
  detail?: TimelineStoredDetail
  detailOmittedReason?: TimelineOmissionReason
}

export interface TimelineRequestDelta {
  meta: TimelineRequestMeta
  sources?: PromptSourceBreakdown
  /** 仅当开启请求正文记录且已采集时携带（已脱敏）。 */
  payloadJson?: string
  /** 仅当开启响应正文记录且已采集时携带（已脱敏）。 */
  responseJson?: string
  responseTruncated?: boolean
}

export interface TimelineRunDelta {
  sessionId: string
  runId: string
  header: TimelineRunHeaderDelta
  /** 新增或更新的事件（按 summary.id upsert）。 */
  events?: TimelineEventDelta[]
  /** 因内存上限被淘汰的事件 id；主进程据此同步删除。 */
  removedEventIds?: string[]
  /** 新增或更新的模型请求（按 meta.id upsert）。 */
  requests?: TimelineRequestDelta[]
  /** 本轮结束，主进程应将运行日志收敛为最终清单。 */
  finished?: boolean
}

export const TIMELINE_VIEWS: readonly TimelineRequestView[] = [
  'meta',
  'messages',
  'tools',
  'params',
  'response',
  'raw',
  'sources',
]

export function isTimelineRequestView(value: unknown): value is TimelineRequestView {
  return typeof value === 'string' && (TIMELINE_VIEWS as readonly string[]).includes(value)
}
