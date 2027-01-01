/**
 * 开发模式「执行详情」的有界内存存储。
 *
 * 只活在 Agent utilityProcess 内，不落盘、不进入会话日志。所有采集入口都自行
 * 吞掉异常：诊断记录失败绝不能影响正常对话、工具执行或审批。对外只暴露与
 * 传输无关的查询方法（snapshot / event / request / diff），后续若要做持久化
 * 或面向正式用户开放，可以在这一层替换存储而不改渲染层协议。
 */

import { createHash } from 'node:crypto'
import type {
  AgentContext,
  ChangedFile,
  ExecutionCapturePolicy,
  ExecutionRecordInfo,
  ExecutionTimeline,
  PromptInspection,
  PromptSourceBreakdown,
  RuntimePayloadMap,
  TimelineEventDelta,
  TimelineEventDetail,
  TimelineEventKind,
  TimelineEventSection,
  TimelineEventStatus,
  TimelineEventSummary,
  TimelineOmissionReason,
  TimelinePromptBlock,
  TimelineRequestCost,
  TimelineRequestDelta,
  TimelineRequestDetail,
  TimelineRequestDiff,
  TimelineRequestMeta,
  TimelineRequestOverview,
  TimelineRequestResponse,
  TimelineRequestStatus,
  TimelineRequestUsage,
  TimelineRequestView,
  TimelineRunDelta,
  TimelineRunSummary,
  TimelineStoredDetail,
  ToolExecutionFacts,
  TurnStatus,
  Usage,
} from '@nioma/protocol'
import { computeContextUsage } from '../main/services/context-usage'
import { PromptInspector } from './prompt-inspector'
import { capText, prettyJson, redactSensitiveText, serializeRedacted } from './redact'
import {
  buildRequestDiff,
  computePromptSources,
  estimateTokens,
  extractRequestParams,
  extractSystemText,
  estimateToolTokens,
  promptBlocks,
  type PromptAssemblyBasis,
} from '../main/services/execution-timeline-analysis'

export interface TimelineStoreOptions {
  maxRuns?: number
  maxEventsPerRun?: number
  maxRequestsPerRun?: number
  maxPayloadBytes?: number
  maxPayloadRequests?: number
  maxSectionChars?: number
  now?: () => number
  /** 增量变化回调：供主进程持久化，失败绝不能影响运行。 */
  onDelta?: (delta: TimelineRunDelta) => void
}

const FULL_CAPTURE: ExecutionCapturePolicy = {
  recordTimeline: true,
  requestBodies: true,
  responseBodies: true,
  toolDetails: true,
  redactSensitive: true,
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24)
}

export interface TimelineRunStart {
  sessionId: string
  runId: string
  startedAt: number
  input: string
  channel: { provider: string; modelId: string }
  channelLabel?: string
  attachments?: Array<{ name?: string; kind?: string }>
  mode?: string
  scope?: string
  planApproval?: boolean
  /** 采集策略；旧测试/开发调试缺省保留完整调试能力。 */
  capture?: ExecutionCapturePolicy
}

export interface TimelineContextInfo {
  toolNames: string[]
  skillNames?: string[]
  memoryCount?: number
  todoCount?: number
  taskCount?: number
  hasProjectInstructions?: boolean
  pluginCount?: number
  contextFiles?: string[]
  toolsOff?: boolean
  mcpMode?: string
  preambleChars?: number
  turnContextChars?: number
}

type StoredRequestLookup = { view: 'request' | 'sources' | 'thinking' | 'response'; requestId: number }
type StoredDetail =
  | { sections: TimelineEventSection[] }
  | StoredRequestLookup

interface StoredEvent {
  summary: TimelineEventSummary
  detail?: StoredDetail
  rev: number
  sentRev: number
}

interface StoredRequest {
  meta: TimelineRequestMeta
  sources?: PromptSourceBreakdown
  responseJson?: string
  responseTruncated?: boolean
  response?: TimelineRequestResponse
  thinkingStream: string
  thinkingChars: number
  firstTokenAt?: number
  requestEventId: string
  thinkingEventId?: string
  toolCallEstimate: number
  toolResultEstimate: number
  rev: number
  sentRev: number
  payloadEmitted: boolean
  responseEmitted: boolean
  sourcesEmitted: boolean
}

function compactionLabel(reason?: string): string {
  switch (reason) {
    case 'manual': return '手动压缩'
    case 'threshold': return '达到阈值自动压缩'
    case 'overflow': return '上下文溢出恢复'
    default: return '上下文压缩'
  }
}

interface StoredRun {
  sessionId: string
  runId: string
  startedAt: number
  finishedAt?: number
  status: TurnStatus
  finished: boolean
  model: { provider: string; modelId: string; channelLabel?: string; contextWindow?: number }
  inputPreview: string
  /** 仅用于采集脱敏的渠道密钥，不在快照/详情里输出，结束时清空。 */
  redactionKey: string
  events: StoredEvent[]
  eventSeq: number
  requests: StoredRequest[]
  currentRequestId?: number
  nextRequestId: number
  summary: TimelineRunSummary
  truncated: boolean
  capture: ExecutionCapturePolicy
  lastSystemPromptHash?: string
  pendingRemovedEventIds: string[]
  lastHeaderFingerprint?: string
  finishedEmitted?: boolean
  compactionEventId?: string
  compactionReason?: string
  retryEventId?: string
  interactionEvents: Map<string, string>
  toolEvents: Map<string, string>
  toolCallRequest: Map<string, number>
}

function clampNow(now: () => number): number {
  const value = now()
  return Number.isFinite(value) ? value : Date.now()
}

function firstLine(text: string, limit = 120): string {
  const single = text.replace(/\s+/g, ' ').trim()
  if (!single) return ''
  return single.length > limit ? `${single.slice(0, limit)}…` : single
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function calculateContextTokens(usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens?: number }): number {
  return asNumber(usage.totalTokens) || usage.input + usage.output + usage.cacheRead + usage.cacheWrite
}

function cacheHitRate(usage: TimelineRequestUsage | undefined): number | null {
  if (!usage) return null
  const denom = usage.input + usage.cacheRead + usage.cacheWrite
  return denom > 0 ? usage.cacheRead / denom : null
}

function usageCost(raw: unknown): TimelineRequestCost | null {
  if (typeof raw !== 'object' || raw === null) return null
  const cost = (raw as { cost?: unknown }).cost
  if (typeof cost !== 'object' || cost === null) return null
  const record = cost as { total?: unknown; totalFromProvider?: unknown }
  const total = record.total
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return null
  if (record.totalFromProvider === true) {
    return { source: 'reported', currency: 'USD', amount: total }
  }
  return total > 0 ? { source: 'catalog', currency: 'USD', amount: total } : null
}

function toolInputSummary(name: string, args: unknown): string {
  if (typeof args !== 'object' || args === null) return ''
  const record = args as Record<string, unknown>
  const pick = (key: string): string | undefined =>
    typeof record[key] === 'string' && record[key] ? String(record[key]) : undefined
  switch (name) {
    case 'bash':
      return firstLine(pick('command') ?? '', 80)
    case 'read':
    case 'write':
    case 'edit':
      return pick('path') ?? ''
    case 'grep':
    case 'find':
      return [pick('pattern'), pick('path')].filter(Boolean).join(' · ')
    case 'web_fetch':
      return pick('url') ?? ''
    case 'web_search':
      return pick('query') ?? ''
    default:
      for (const value of Object.values(record)) {
        if (typeof value === 'string' && value.trim()) return firstLine(value, 80)
        if (typeof value === 'number' || typeof value === 'boolean') return String(value)
      }
      return ''
  }
}

function compactInputSummary(name: string, args: unknown): string {
  const summary = toolInputSummary(name, args)
  return summary ? `${name} · ${summary}` : name
}

function summarizeResponseText(response: TimelineRequestResponse): string {
  if (response.errorMessage) return `失败：${firstLine(response.errorMessage, 100)}`
  if (response.toolCalls.length > 0) {
    return `工具调用：${response.toolCalls.map((call) => call.name).join('、')}`
  }
  if (response.thinking && !response.text) return `仅思考内容（${response.thinking.length} 字符）`
  const text = firstLine(response.text)
  return text || '（空回复）'
}

export class ExecutionTimelineStore {
  private readonly runs: StoredRun[] = []
  private readonly payloads: PromptInspector
  private readonly maxRuns: number
  private readonly maxEventsPerRun: number
  private readonly maxRequestsPerRun: number
  private readonly maxSectionChars: number
  private readonly now: () => number
  private readonly onDelta?: (delta: TimelineRunDelta) => void

  constructor(options: TimelineStoreOptions = {}) {
    this.maxRuns = options.maxRuns ?? 16
    this.maxEventsPerRun = options.maxEventsPerRun ?? 5000
    this.maxRequestsPerRun = options.maxRequestsPerRun ?? 1000
    this.maxSectionChars = options.maxSectionChars ?? 64 * 1024
    this.now = options.now ?? Date.now
    this.onDelta = options.onDelta
    this.payloads = new PromptInspector(options.maxPayloadBytes ?? 32 * 1024 * 1024, options.maxPayloadRequests ?? 256)
  }

  /** 开一轮时间线。返回绑定了 sessionId/runId 的句柄，供运行时高频调用。 */
  startRun(meta: TimelineRunStart, redactionKey = ''): TimelineRunHandle {
    const capture: ExecutionCapturePolicy = meta.capture ?? FULL_CAPTURE
    if (!capture.recordTimeline) {
      return new TimelineRunHandle(this, meta.sessionId, meta.runId, false)
    }
    try {
      while (this.runs.length >= Math.max(1, this.maxRuns)) {
        const oldestIndex = this.runs
          .map((run, index) => ({ run, index }))
          .sort((a, b) => {
            const aFinished = a.run.finishedAt ?? Number.MAX_SAFE_INTEGER
            const bFinished = b.run.finishedAt ?? Number.MAX_SAFE_INTEGER
            return a.run.startedAt - b.run.startedAt || aFinished - bFinished
          })[0]!.index
        const [removed] = this.runs.splice(oldestIndex, 1)
        if (removed) this.payloads.removeRun(removed.sessionId, removed.runId)
      }
      const key = redactionKey.trim()
      const input = redactSensitiveText(meta.input, key, capture.redactSensitive)
      const run: StoredRun = {
        sessionId: meta.sessionId,
        runId: meta.runId,
        startedAt: meta.startedAt,
        status: 'running',
        finished: false,
        model: {
          provider: meta.channel.provider,
          modelId: meta.channel.modelId,
          ...(meta.channelLabel ? { channelLabel: meta.channelLabel } : {}),
        },
        inputPreview: firstLine(input, 160),
        redactionKey: key,
        events: [],
        eventSeq: 0,
        requests: [],
        nextRequestId: 1,
        summary: {
          totalDurationMs: 0,
          modelRequests: 0,
          toolCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          cacheHitRate: null,
          cost: null,
          status: 'running',
          startedAt: meta.startedAt,
        },
        truncated: false,
        capture,
        pendingRemovedEventIds: [],
        interactionEvents: new Map(),
        toolEvents: new Map(),
        toolCallRequest: new Map(),
      }
      this.runs.push(run)
      const header = [
        meta.mode ? `模式：${meta.mode}` : null,
        meta.scope ? `范围：${meta.scope}` : null,
        meta.planApproval ? '计划审批：开启' : null,
        meta.channelLabel ? `渠道：${meta.channelLabel}` : null,
        (meta.attachments?.length ?? 0) > 0 ? `附件：${meta.attachments!.length} 个` : null,
      ].filter((line): line is string => Boolean(line))
      const sections: TimelineEventSection[] = []
      if (capture.requestBodies) {
        const inputSection = capText(input || '（空输入）', this.maxSectionChars)
        sections.push({ label: '用户输入', text: inputSection.text, truncated: inputSection.truncated })
        if (header.length > 0) sections.push({ label: '本轮参数', text: header.join('\n') })
      }
      this.appendEvent(run, {
        kind: 'user_input',
        label: '用户输入',
        startedAt: meta.startedAt,
        endedAt: meta.startedAt,
        durationMs: 0,
        status: 'ok',
        summary: firstLine(input, 120) || '（空输入）',
        ...(capture.requestBodies
          ? { detail: { sections } }
          : { detailOmittedReason: 'request_body_disabled' as TimelineOmissionReason }),
      })
      this.emitChanges(run)
      return new TimelineRunHandle(this, run.sessionId, run.runId, true)
    } catch {
      return new TimelineRunHandle(this, meta.sessionId, meta.runId, capture.recordTimeline)
    }
  }

  /**
   * 设置变化时更新运行中轮次的采集策略：关闭的详细内容立即停止采集，
   * 并清空运行中已保留的请求/响应正文缓存，不等本轮结束。
   */
  applyPolicy(policy: ExecutionCapturePolicy): void {
    try {
      for (const run of this.runs) {
        if (run.finished) continue
        run.capture = {
          recordTimeline: policy.recordTimeline,
          requestBodies: policy.recordTimeline && policy.requestBodies,
          responseBodies: policy.recordTimeline && policy.responseBodies,
          toolDetails: policy.recordTimeline && policy.toolDetails,
          redactSensitive: policy.redactSensitive,
        }
        if (!run.capture.requestBodies) {
          this.payloads.removeRun(run.sessionId, run.runId)
        }
        if (!run.capture.responseBodies) {
          for (const request of run.requests) {
            request.thinkingStream = ''
            request.responseJson = undefined
            request.responseTruncated = undefined
            request.response = undefined
            if (request.meta.responseRecorded) {
              request.meta.responseRecorded = false
              request.meta.responseOmittedReason = 'response_body_disabled'
              request.rev += 1
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  /** 兼容旧的“查看提示词”接口：读取同一份请求体存储。 */
  inspectPrompt(payload: RuntimePayloadMap['inspectPrompt']): PromptInspection {
    try {
      return this.payloads.read(payload)
    } catch {
      return { requests: [] }
    }
  }

  /** 最近的轮次句柄（供手动上下文压缩等轮次外事件挂到当前会话时间线上）。 */
  latestRunHandle(sessionId: string): TimelineRunHandle | undefined {
    try {
      const run = this.findRun(sessionId)
      return run ? new TimelineRunHandle(this, run.sessionId, run.runId) : undefined
    } catch {
      return undefined
    }
  }

  private findRun(sessionId: string, runId?: string): StoredRun | undefined {
    if (runId) return this.runs.find((run) => run.sessionId === sessionId && run.runId === runId)
    const candidates = this.runs.filter((run) => run.sessionId === sessionId)
    if (candidates.length === 0) return undefined
    return candidates.reduce((latest, run) =>
      run.startedAt >= latest.startedAt ? run : latest,
    )
  }

  private redact(run: StoredRun, text: string): string {
    return redactSensitiveText(text, run.redactionKey, run.capture.redactSensitive)
  }

  private serialize(run: StoredRun, value: unknown): string {
    return serializeRedacted(value, run.redactionKey, run.capture.redactSensitive)
  }

  private appendEvent(
    run: StoredRun,
    input: {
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
      parallel?: boolean
      detail?: StoredDetail
      detailOmittedReason?: TimelineOmissionReason
    },
  ): StoredEvent {
    if (run.events.length >= this.maxEventsPerRun) {
      // 丢弃最旧的事件以限制内存；运行摘要里的计数不依赖事件列表。
      const removed = run.events.shift()
      if (removed) run.pendingRemovedEventIds.push(removed.summary.id)
      run.truncated = true
    }
    const summary: TimelineEventSummary = {
      id: `evt-${run.runId.slice(0, 8)}-${++run.eventSeq}`,
      kind: input.kind,
      label: input.label,
      startedAt: input.startedAt,
      ...(input.endedAt !== undefined ? { endedAt: input.endedAt } : {}),
      ...(input.durationMs !== undefined ? { durationMs: Math.max(0, input.durationMs) } : {}),
      status: input.status,
      summary: input.summary,
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.interactionId ? { interactionId: input.interactionId } : {}),
      ...(input.parallel ? { parallel: true } : {}),
      hasDetail: Boolean(input.detail),
      ...(input.detailOmittedReason ? { detailOmittedReason: input.detailOmittedReason } : {}),
    }
    const stored: StoredEvent = {
      summary,
      ...(input.detail ? { detail: input.detail } : {}),
      rev: 1,
      sentRev: 0,
    }
    run.events.push(stored)
    return stored
  }

  private updateEvent(
    event: StoredEvent | undefined,
    patch: Partial<TimelineEventSummary>,
    detail?: StoredDetail,
  ): void {
    if (!event) return
    Object.assign(event.summary, patch)
    if (detail) {
      event.detail = detail
      event.summary.hasDetail = true
      delete event.summary.detailOmittedReason
    }
    event.rev += 1
  }

  private recordInfo(run: StoredRun): ExecutionRecordInfo {
    const state = (enabled: boolean): 'recorded' | 'not_recorded' => (enabled ? 'recorded' : 'not_recorded')
    return {
      version: 1,
      // 运行时只知道采集阶段；落盘时由主进程改写为真实加密状态。
      protectedAtRest: false,
      requestBodies: state(run.capture.requestBodies),
      responseBodies: state(run.capture.responseBodies),
      toolDetails: state(run.capture.toolDetails),
      redactionEnabled: run.capture.redactSensitive,
    }
  }

  private emitChanges(run: StoredRun): void {
    const sink = this.onDelta
    if (!sink) return
    if (!run.capture.recordTimeline) return
    try {
      const events: TimelineEventDelta[] = []
      for (const event of run.events) {
        if (event.rev <= event.sentRev) continue
        const detail: TimelineStoredDetail | undefined = event.detail
          ? 'sections' in event.detail
            ? { kind: 'sections', sections: event.detail.sections.map((section) => ({ ...section })) }
            : { kind: 'request', requestId: event.detail.requestId, view: event.detail.view }
          : undefined
        events.push({
          summary: { ...event.summary },
          ...(detail ? { detail } : {}),
          ...(event.summary.detailOmittedReason
            ? { detailOmittedReason: event.summary.detailOmittedReason }
            : {}),
        })
        event.sentRev = event.rev
      }
      const requests: TimelineRequestDelta[] = []
      for (const request of run.requests) {
        if (request.rev <= request.sentRev) continue
        const delta: TimelineRequestDelta = { meta: { ...request.meta } }
        if (!request.payloadEmitted && run.capture.requestBodies) {
          const entry = this.payloads.entry(run.sessionId, run.runId, request.meta.id)
          if (entry?.json) delta.payloadJson = entry.json
          request.payloadEmitted = true
        }
        if (!request.responseEmitted && request.responseJson) {
          delta.responseJson = request.responseJson
          if (request.responseTruncated) delta.responseTruncated = true
          request.responseEmitted = true
        }
        if (!request.sourcesEmitted && request.sources && run.capture.requestBodies) {
          delta.sources = request.sources
          request.sourcesEmitted = true
        }
        requests.push(delta)
        request.sentRev = request.rev
      }
      const removedEventIds = run.pendingRemovedEventIds.splice(0)
      const now = clampNow(this.now)
      const summary: TimelineRunSummary = {
        ...run.summary,
        ...(run.finishedAt === undefined
          ? { totalDurationMs: Math.max(0, now - run.startedAt) }
          : {}),
      }
      const header = {
        status: run.status,
        startedAt: run.startedAt,
        ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
        durationMs: Math.max(0, (run.finishedAt ?? now) - run.startedAt),
        model: { provider: run.model.provider, modelId: run.model.modelId, ...(run.model.channelLabel ? { channelLabel: run.model.channelLabel } : {}) },
        ...(run.inputPreview ? { inputPreview: run.inputPreview } : {}),
        summary,
        ...(run.truncated ? { truncated: true } : {}),
        record: this.recordInfo(run),
      }
      const fingerprint = JSON.stringify({ header, removedEventIds, finished: Boolean(run.finished) })
      if (
        events.length === 0 &&
        requests.length === 0 &&
        removedEventIds.length === 0 &&
        fingerprint === run.lastHeaderFingerprint
      ) {
        return
      }
      run.lastHeaderFingerprint = fingerprint
      const finished = run.finished && !run.finishedEmitted
      if (finished) run.finishedEmitted = true
      sink({
        sessionId: run.sessionId,
        runId: run.runId,
        header,
        ...(events.length > 0 ? { events } : {}),
        ...(removedEventIds.length > 0 ? { removedEventIds } : {}),
        ...(requests.length > 0 ? { requests } : {}),
        ...(finished ? { finished: true } : {}),
      })
    } catch {
      // 传输失败不影响运行时与正常对话。
    }
  }

  /** 供运行时句柄在直接修改运行字段后触发增量变化。 */
  flushRun(sessionId: string, runId: string): void {
    try {
      const run = this.findRun(sessionId, runId)
      if (run) this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  private findEvent(run: StoredRun, eventId: string): StoredEvent | undefined {
    return run.events.find((event) => event.summary.id === eventId)
  }

  private findToolEvent(run: StoredRun, toolCallId: string): StoredEvent | undefined {
    const id = run.toolEvents.get(toolCallId)
    if (!id) return undefined
    const event = this.findEvent(run, id)
    if (event) return event
    // 事件因上限被淘汰时，按 summary 里的 toolCallId 兜底。
    return run.events.find((item) => item.summary.toolCallId === toolCallId)
  }

  private recomputeLiveSummary(run: StoredRun): void {
    const requests = run.requests
    let input = 0
    let output = 0
    let reasoning = 0
    let cacheRead = 0
    let cacheWrite = 0
    let total = 0
    for (const request of requests) {
      const usage = request.meta.usage
      if (!usage) continue
      input += usage.input
      output += usage.output
      reasoning += usage.reasoning ?? 0
      cacheRead += usage.cacheRead
      cacheWrite += usage.cacheWrite
      total += usage.total
    }
    const seenTools = new Set<string>()
    let toolCalls = 0
    for (const event of run.events) {
      if (event.summary.kind !== 'tool_call') continue
      const key = event.summary.toolCallId ?? event.summary.id
      if (!seenTools.has(key)) {
        seenTools.add(key)
        toolCalls += 1
      }
    }
    const current = run.summary
    const finishedAt = current.finishedAt
    run.summary = {
      ...current,
      modelRequests: requests.length,
      toolCalls: Math.max(toolCalls, current.toolCalls),
      inputTokens: input,
      outputTokens: output,
      reasoningTokens: reasoning,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      totalTokens: total,
      cacheHitRate:
        input + cacheRead + cacheWrite > 0 ? cacheRead / (input + cacheRead + cacheWrite) : null,
      totalDurationMs: Math.max(0, (finishedAt ?? this.now()) - run.startedAt),
    }
  }

  /** 内部句柄回调入口；由 TimelineRunHandle 调用，全部做了异常隔离。 */
  beginRequest(
    run: StoredRun,
    payload: unknown,
    apiKey: string,
    basis: PromptAssemblyBasis,
  ): number | undefined {
    try {
      if (run.currentRequestId !== undefined) {
        const previous = run.requests.find((item) => item.meta.id === run.currentRequestId)
        if (previous && previous.meta.status === 'pending') {
          const now = this.now()
          previous.meta.status = 'error'
          previous.meta.error = '下一次请求开始前未收到此请求的响应'
          previous.meta.endedAt = now
          previous.meta.durationMs = Math.max(0, now - previous.meta.at)
          previous.rev += 1
          const event = this.findEvent(run, previous.requestEventId)
          this.updateEvent(event, {
            status: 'error',
            endedAt: now,
            durationMs: previous.meta.durationMs,
            summary: `第 ${previous.meta.id} 次模型请求 · 未收到响应`,
          })
        }
      }
      const id = run.nextRequestId
      run.nextRequestId += 1
      const at = this.now()
      if (!run.redactionKey && apiKey.trim()) run.redactionKey = apiKey.trim()
      // 未开启请求正文记录时，不进入 PromptInspector、不保留任何消息/工具定义原文。
      if (run.capture.requestBodies) {
        this.payloads.capture(
          run.sessionId,
          run.runId,
          id,
          payload,
          apiKey,
          run.capture.redactSensitive,
        )
      }
      const stored = run.capture.requestBodies
        ? this.payloads.entry(run.sessionId, run.runId, id)
        : undefined
      const hasPayload = Boolean(stored?.json)
      let params: Record<string, unknown> = {}
      let sources: PromptSourceBreakdown | undefined
      let toolEstimate = { toolCallEstimate: 0, toolResultEstimate: 0 }
      try {
        const rawParams = extractRequestParams(payload)
        params = JSON.parse(this.serialize(run, rawParams)) as Record<string, unknown>
      } catch {
        params = {}
      }
      if (run.capture.requestBodies) {
        try {
          sources = computePromptSources(payload, basis)
        } catch {
          sources = undefined
        }
      }
      try {
        toolEstimate = estimateToolTokens(payload)
      } catch {
        toolEstimate = { toolCallEstimate: 0, toolResultEstimate: 0 }
      }
      const systemText = (() => {
        try {
          return extractSystemText(payload)
        } catch {
          return ''
        }
      })()
      const systemHash = hashText(systemText)
      if (run.lastSystemPromptHash === undefined || run.lastSystemPromptHash !== systemHash) {
        const entryCount = sources?.entries.length ?? 0
        this.appendEvent(run, {
          kind: 'system_prompt',
          label: '系统提示词组装',
          startedAt: at,
          endedAt: at,
          durationMs: 0,
          status: 'ok',
          summary: run.capture.requestBodies
            ? `系统提示词 · ${systemText.length} 字符 · ${entryCount} 个来源项`
            : '系统提示词已组装（未记录正文）',
          requestId: id,
          ...(run.capture.requestBodies
            ? { detail: { view: 'sources' as const, requestId: id } }
            : { detailOmittedReason: 'request_body_disabled' as TimelineOmissionReason }),
        })
        run.lastSystemPromptHash = systemHash
      }
      const requestEvent = this.appendEvent(run, {
        kind: 'model_request',
        label: '模型请求',
        startedAt: at,
        status: 'running',
        summary: `第 ${id} 次模型请求 · ${run.model.channelLabel ?? run.model.provider}/${run.model.modelId}`,
        requestId: id,
        detail: { view: 'request', requestId: id },
      })
      let contextUsage: ReturnType<typeof computeContextUsage> | undefined
      try {
        // Round 24：即使未开启请求正文记录，也计算脱敏的上下文组成（只有尺寸/来源标识）。
        contextUsage = computeContextUsage(payload, basis, {
          requestId: id,
          agentRole: basis.agentRole ?? 'main',
        })
      } catch {
        contextUsage = undefined
      }
      const meta: TimelineRequestMeta = {
        id,
        provider: run.model.provider,
        modelId:
          (typeof params.model === 'string' && params.model) || run.model.modelId,
        ...(run.model.channelLabel ? { channelLabel: run.model.channelLabel } : {}),
        at,
        status: 'pending',
        params,
        ...(stored ? { payloadBytes: stored.bytes } : {}),
        ...(contextUsage ? { contextUsage: contextUsage as TimelineRequestMeta['contextUsage'] } : {}),
        hasPayload,
        ...(hasPayload
          ? {}
          : run.capture.requestBodies
            ? { payloadOmittedReason: 'size_limit' as TimelineOmissionReason }
            : { payloadOmittedReason: 'request_body_disabled' as TimelineOmissionReason }),
        attempts: [],
        ...(run.model.contextWindow
          ? { context: { tokens: null, window: run.model.contextWindow, percent: null } }
          : {}),
      }
      const request: StoredRequest = {
        meta,
        ...(sources ? { sources } : {}),
        thinkingStream: '',
        thinkingChars: 0,
        requestEventId: requestEvent.summary.id,
        toolCallEstimate: toolEstimate.toolCallEstimate,
        toolResultEstimate: toolEstimate.toolResultEstimate,
        rev: 1,
        sentRev: 0,
        payloadEmitted: false,
        responseEmitted: false,
        sourcesEmitted: false,
      }
      run.requests.push(request)
      if (run.requests.length > this.maxRequestsPerRun) {
        run.requests.shift()
        run.truncated = true
      }
      run.currentRequestId = id
      this.recomputeLiveSummary(run)
      this.emitChanges(run)
      return id
    } catch {
      return undefined
    }
  }

  markFirstToken(run: StoredRun, at: number): void {
    try {
      const request = this.currentRequest(run)
      if (!request || request.meta.status !== 'pending') return
      if (request.firstTokenAt === undefined) {
        request.firstTokenAt = at
        request.meta.firstTokenMs = Math.max(0, at - request.meta.at)
        request.rev += 1
        this.emitChanges(run)
      }
    } catch {
      // ignore
    }
  }

  thinkingDelta(run: StoredRun, text: string, at: number): void {
    try {
      const request = this.currentRequest(run)
      if (!request || request.meta.status !== 'pending') return
      this.markFirstToken(run, at)
      request.thinkingChars = Math.min(1_000_000, request.thinkingChars + text.length)
      if (run.capture.responseBodies && request.thinkingStream.length < 256 * 1024) {
        request.thinkingStream = (request.thinkingStream + text).slice(0, 256 * 1024)
      }
      if (!request.thinkingEventId) {
        const event = this.appendEvent(run, {
          kind: 'thinking',
          label: '思考内容',
          startedAt: request.firstTokenAt ?? at,
          status: 'running',
          summary: '模型思考中…',
          requestId: request.meta.id,
          ...(run.capture.responseBodies
            ? { detail: { view: 'thinking' as const, requestId: request.meta.id } }
            : { detailOmittedReason: 'response_body_disabled' as TimelineOmissionReason }),
        })
        request.thinkingEventId = event.summary.id
        this.emitChanges(run)
      }
    } catch {
      // ignore
    }
  }

  private currentRequest(run: StoredRun): StoredRequest | undefined {
    if (run.currentRequestId === undefined) return undefined
    return run.requests.find((request) => request.meta.id === run.currentRequestId)
  }

  completeResponse(
    run: StoredRun,
    raw: {
      text: string
      thinking: string
      toolCalls: Array<{ id: string; name: string; arguments: unknown }>
      stopReason?: string
      errorMessage?: string
      usage?: {
        input?: number
        output?: number
        cacheRead?: number
        cacheWrite?: number
        totalTokens?: number
        reasoning?: number
        cost?: unknown
      }
      provider?: string
      model?: string
      responseModel?: string
      responseId?: string
      durationMs?: number
    },
    at: number,
  ): void {
    try {
      const request = this.currentRequest(run)
      if (!request) return
      const meta = request.meta
      const status: TimelineRequestStatus =
        raw.stopReason === 'error'
          ? 'error'
          : raw.stopReason === 'aborted' || raw.stopReason === 'cancelled'
            ? 'cancelled'
            : 'ok'
      const rawUsage = raw.usage
      const input = asNumber(rawUsage?.input)
      const output = asNumber(rawUsage?.output)
      const cacheRead = asNumber(rawUsage?.cacheRead)
      const cacheWrite = asNumber(rawUsage?.cacheWrite)
      const totalTokens = asNumber(rawUsage?.totalTokens) || input + output + cacheRead + cacheWrite
      const thinkingText = raw.thinking || request.thinkingStream
      const reasoningReported = typeof rawUsage?.reasoning === 'number' && Number.isFinite(rawUsage.reasoning)
      const reasoning = reasoningReported
        ? asNumber(rawUsage?.reasoning)
        : thinkingText.trim()
          ? estimateTokens(thinkingText.length)
          : 0
      const usage: TimelineRequestUsage = {
        input,
        output,
        ...(reasoning > 0 || reasoningReported
          ? { reasoning, reasoningReported }
          : {}),
        cacheRead,
        cacheWrite,
        total: totalTokens,
        toolCallEstimate: request.toolCallEstimate,
        toolResultEstimate: request.toolResultEstimate,
        estimated: !rawUsage || (rawUsage.input === undefined && rawUsage.output === undefined),
      }
      meta.status = status
      meta.endedAt = at
      meta.durationMs = Math.max(0, at - meta.at)
      meta.firstTokenMs = request.firstTokenAt
        ? Math.max(0, request.firstTokenAt - meta.at)
        : null
      meta.generationMs = request.firstTokenAt
        ? Math.max(0, at - request.firstTokenAt)
        : meta.durationMs
      meta.outputTokensPerSecond =
        output > 0 && meta.generationMs && meta.generationMs > 0
          ? output / (meta.generationMs / 1000)
          : null
      meta.usage = usage
      if (meta.contextUsage && rawUsage) {
        const inputTokens = input > 0 ? input : null
        meta.contextUsage = {
          ...meta.contextUsage,
          providerUsage: {
            inputTokens,
            cacheReadTokens: cacheRead > 0 ? cacheRead : null,
            cacheWriteTokens: cacheWrite > 0 ? cacheWrite : null,
          },
          measurements: {
            ...meta.contextUsage.measurements,
            providerInputTokens: inputTokens !== null ? 'provider-actual' : meta.contextUsage.measurements.providerInputTokens,
          },
        }
      }
      const window = run.model.contextWindow ?? 0
      const contextTokens = totalTokens > 0 ? totalTokens : null
      meta.context = {
        tokens: contextTokens,
        window,
        percent: contextTokens != null && window > 0 ? (contextTokens / window) * 100 : null,
      }
      meta.cost = usageCost(rawUsage)
      if (raw.errorMessage) meta.error = this.redact(run, raw.errorMessage)
      if (request.sources) {
        if (input + cacheRead + cacheWrite > 0) {
          request.sources.exactPromptTokens = input + cacheRead + cacheWrite
        }
      }
      const storeResponse = run.capture.responseBodies
      const response: TimelineRequestResponse = {
        // 未开启响应正文记录时，只计算安全摘要，绝不保留回复/思考/工具参数正文。
        text: storeResponse ? raw.text : '',
        thinking: storeResponse ? thinkingText : '',
        toolCalls: storeResponse ? raw.toolCalls : [],
        ...(raw.stopReason ? { stopReason: raw.stopReason } : {}),
        ...(raw.errorMessage ? { errorMessage: this.redact(run, raw.errorMessage) } : {}),
        ...(rawUsage ? { usage: rawUsage } : {}),
      }
      if (storeResponse) {
        request.response = response
        meta.responseRecorded = true
        meta.responseSummary = summarizeResponseText(response)
        try {
          const responseJson = this.serialize(
            run,
            {
              provider: raw.provider,
              model: raw.model,
              responseModel: raw.responseModel,
              responseId: raw.responseId,
              stopReason: raw.stopReason,
              errorMessage: raw.errorMessage ? this.redact(run, raw.errorMessage) : undefined,
              text: raw.text,
              thinking: thinkingText,
              toolCalls: raw.toolCalls,
              usage: rawUsage,
              durationMs: raw.durationMs,
            },
          )
          const limited = capText(responseJson, 256 * 1024)
          request.responseJson = limited.text
          request.responseTruncated = limited.truncated
        } catch {
          request.responseJson = undefined
        }
      } else {
        request.response = undefined
        request.responseJson = undefined
        meta.responseRecorded = false
        meta.responseOmittedReason = 'response_body_disabled'
        meta.responseSummary = raw.errorMessage
          ? `失败：${firstLine(this.redact(run, raw.errorMessage), 100)}`
          : raw.toolCalls.length > 0
            ? `工具调用：${raw.toolCalls.map((call) => call.name).join('、')}`
            : raw.text
              ? '文本回复（未记录正文）'
              : thinkingText.trim()
                ? `仅思考内容（${thinkingText.length} 字符，未记录正文）`
                : '（未记录正文）'
      }
      request.rev += 1
      // 关联本响应发出的工具调用，供同轮后续 tool 事件引用 requestId。
      for (const call of raw.toolCalls) {
        if (call.id) run.toolCallRequest.set(call.id, meta.id)
      }
      const requestEvent = this.findEvent(run, request.requestEventId)
      this.updateEvent(requestEvent, {
        status: status === 'ok' ? 'ok' : status === 'error' ? 'error' : 'stopped',
        endedAt: at,
        durationMs: meta.durationMs,
        summary: `第 ${meta.id} 次模型请求 · ${meta.modelId} · ${formatDuration(meta.durationMs)}${
          status === 'error' ? ' · 失败' : status === 'cancelled' ? ' · 已取消' : ''
        }`,
      })

      if (thinkingText.trim()) {
        const thinkingEvent = request.thinkingEventId
          ? this.findEvent(run, request.thinkingEventId)
          : undefined
        const thinkingSummary = storeResponse
          ? `思考内容 · ${thinkingText.length} 字符（可展示内容）`
          : `思考内容 · ${thinkingText.length} 字符（未记录正文）`
        const thinkingDetail: StoredDetail | undefined = storeResponse
          ? { view: 'thinking', requestId: meta.id }
          : undefined
        if (thinkingEvent) {
          this.updateEvent(
            thinkingEvent,
            {
              status: 'ok',
              endedAt: at,
              durationMs: Math.max(0, at - thinkingEvent.summary.startedAt),
              summary: thinkingSummary,
              ...(!storeResponse ? { hasDetail: false, detailOmittedReason: 'response_body_disabled' as TimelineOmissionReason } : {}),
            },
            thinkingDetail,
          )
        } else {
          const created = this.appendEvent(run, {
            kind: 'thinking',
            label: '思考内容',
            startedAt: request.firstTokenAt ?? meta.at,
            endedAt: at,
            durationMs: Math.max(0, at - (request.firstTokenAt ?? meta.at)),
            status: 'ok',
            summary: thinkingSummary,
            requestId: meta.id,
            ...(thinkingDetail
              ? { detail: thinkingDetail }
              : { detailOmittedReason: 'response_body_disabled' as TimelineOmissionReason }),
          })
          request.thinkingEventId = created.summary.id
        }
      } else if (request.thinkingEventId) {
        const thinkingEvent = this.findEvent(run, request.thinkingEventId)
        this.updateEvent(thinkingEvent, {
          status: 'stopped',
          endedAt: at,
          durationMs: Math.max(0, at - thinkingEvent!.summary.startedAt),
          summary: '思考内容 · 渠道未提供可展示内容',
        })
      }

      const responseEvent = this.appendEvent(run, {
        kind: 'model_response',
        label: '模型回复',
        startedAt: request.firstTokenAt ?? meta.at,
        endedAt: at,
        durationMs: Math.max(0, at - (request.firstTokenAt ?? meta.at)),
        status: status === 'ok' ? 'ok' : status === 'error' ? 'error' : 'stopped',
        summary: meta.responseSummary,
        requestId: meta.id,
        detail: { view: 'response', requestId: meta.id },
      })
      if (status === 'error') {
        const errorText = meta.error ?? '模型请求失败'
        this.appendEvent(run, {
          kind: 'error',
          label: '模型请求异常',
          startedAt: at,
          endedAt: at,
          status: 'error',
          summary: firstLine(errorText, 120),
          requestId: meta.id,
          detail: {
            sections: this.cappedSections([{ label: '错误信息', text: errorText }]),
          },
        })
      }
      void responseEvent.summary.id
      request.rev += 1
      run.currentRequestId = undefined
      this.recomputeLiveSummary(run)
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  private cappedSections(sections: TimelineEventSection[]): TimelineEventSection[] {
    return sections.map((section) => {
      const limited = capText(section.text, this.maxSectionChars)
      return {
        ...section,
        text: limited.text,
        ...(limited.truncated ? { truncated: true } : {}),
      }
    })
  }

  contextBuilt(run: StoredRun, info: TimelineContextInfo): void {
    try {
      if (run.events.some((event) => event.summary.kind === 'context_build')) return
      const at = this.now()
      const parts = [
        `${info.toolNames.length} 个工具`,
        `${info.skillNames?.length ?? 0} 个技能`,
        `${info.memoryCount ?? 0} 条记忆`,
        `${info.todoCount ?? 0} 条待办`,
        `${info.taskCount ?? 0} 条步骤`,
        info.pluginCount ? `${info.pluginCount} 个插件配置` : null,
        info.hasProjectInstructions ? '含项目规则' : null,
        info.toolsOff ? '工具关闭' : null,
        info.mcpMode ? `MCP：${info.mcpMode}` : null,
      ].filter((part): part is string => Boolean(part))
      const detail = {
        schemaVersion: 1,
        ...info,
        generatedAt: at,
      }
      const detailed = run.capture.requestBodies || run.capture.toolDetails
      this.appendEvent(run, {
        kind: 'context_build',
        label: '上下文构建',
        startedAt: at,
        endedAt: at,
        durationMs: 0,
        status: 'ok',
        summary: parts.join(' · '),
        ...(detailed
          ? {
              detail: {
                sections: this.cappedSections([
                  { label: '组装概要', text: parts.join(' · ') },
                  { label: '组装事实（JSON）', text: prettyJson(JSON.stringify(detail)), language: 'json' },
                ]),
              },
            }
          : { detailOmittedReason: 'tool_details_disabled' as TimelineOmissionReason }),
      })
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  fileChanged(run: StoredRun, changes: ChangedFile[]): void {
    try {
      if (changes.length === 0) return
      const at = this.now()
      const stats = changes.reduce(
        (sum, change) => ({ added: sum.added + (change.added || 0), removed: sum.removed + (change.removed || 0) }),
        { added: 0, removed: 0 },
      )
      const names = changes.map((change) => change.path.split('/').slice(-2).join('/'))
      const detail: TimelineEventSection[] = [
        {
          label: '改动文件',
          text: changes
            .map(
              (change) =>
                `${change.path}（+${change.added} / -${change.removed}${change.isNew ? ' · 新建' : ''}${
                  change.reverted ? ' · 已撤销' : ''
                }）`,
            )
            .join('\n'),
        },
      ]
      if (run.capture.toolDetails) {
        for (const change of changes) {
          if (change.diff) {
            detail.push({
              label: `diff · ${change.path.split('/').slice(-2).join('/')}${change.diffTruncated ? '（已截断）' : ''}`,
              text: this.redact(run, change.diff),
              language: 'diff',
            })
          }
        }
      }
      this.appendEvent(run, {
        kind: 'file_change',
        label: '文件修改',
        startedAt: at,
        endedAt: at,
        durationMs: 0,
        status: 'ok',
        summary: `${names.join('、')} · +${stats.added} -${stats.removed}`,
        ...(run.capture.toolDetails
          ? { detail: { sections: this.cappedSections(detail) } }
          : { detailOmittedReason: 'tool_details_disabled' as TimelineOmissionReason }),
      })
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  toolStart(run: StoredRun, toolCallId: string, name: string, args: unknown, at: number): void {
    try {
      const running = run.events.filter(
        (event) => event.summary.kind === 'tool_call' && event.summary.status === 'running',
      )
      const parallel = running.length > 0
      if (parallel) {
        for (const event of running) event.summary.parallel = true
      }
      const detail: TimelineEventSection[] | undefined = run.capture.toolDetails
        ? [
            {
              label: '调用参数',
              text: prettyJson(this.serialize(run, args ?? {})),
              language: 'json',
            },
          ]
        : undefined
      const event = this.appendEvent(run, {
        kind: 'tool_call',
        label: `工具调用 · ${name}`,
        startedAt: at,
        status: 'running',
        summary: this.redact(run, compactInputSummary(name, args)),
        toolCallId,
        ...(parallel ? { parallel: true } : {}),
        ...(detail
          ? { detail: { sections: this.cappedSections(detail) } }
          : { detailOmittedReason: 'tool_details_disabled' as TimelineOmissionReason }),
      })
      const requestId = run.toolCallRequest.get(toolCallId)
      if (requestId !== undefined) event.summary.requestId = requestId
      run.toolEvents.set(toolCallId, event.summary.id)
      this.recomputeLiveSummary(run)
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  toolEnd(
    run: StoredRun,
    toolCallId: string,
    name: string,
    args: unknown,
    info: {
      isError?: boolean
      durationMs?: number
      outputSummary?: string
      result?: unknown
      execution?: ToolExecutionFacts
      producedFile?: string
    },
    at: number,
  ): void {
    try {
      const detailsEnabled = run.capture.toolDetails
      const event =
        this.findToolEvent(run, toolCallId) ??
        (() => {
          const startedAt = at - (info.durationMs ?? 0)
          return this.appendEvent(run, {
            kind: 'tool_call',
            label: `工具调用 · ${name}`,
            startedAt,
            status: 'running',
            summary: this.redact(run, compactInputSummary(name, args)),
            toolCallId,
            ...(detailsEnabled
              ? {
                  detail: {
                    sections: this.cappedSections([
                      { label: '调用参数', text: prettyJson(this.serialize(run, args ?? {})), language: 'json' },
                    ]),
                  },
                }
              : { detailOmittedReason: 'tool_details_disabled' as TimelineOmissionReason }),
          })
        })()
      const startedAt = event.summary.startedAt
      const durationMs = info.durationMs ?? Math.max(0, at - startedAt)
      const status: TimelineEventStatus = info.isError ? 'error' : 'ok'
      let detail: StoredDetail | undefined
      if (detailsEnabled) {
        const existingSections =
          event.detail && 'sections' in event.detail ? event.detail.sections.slice() : []
        if (!existingSections.some((section) => section.label === '调用参数')) {
          existingSections.unshift({
            label: '调用参数',
            text: prettyJson(this.serialize(run, args ?? {})),
            language: 'json',
          })
        }
        if (info.outputSummary) {
          existingSections.push({ label: '执行结果摘要', text: this.redact(run, info.outputSummary) })
        }
        if (info.result !== undefined) {
          let outputText = ''
          try {
            outputText = prettyJson(this.serialize(run, info.result))
          } catch {
            outputText = redactSensitiveText(String(info.result), run.redactionKey, run.capture.redactSensitive)
          }
          existingSections.push({ label: '执行结果', text: outputText, language: 'json' })
        }
        if (info.execution) {
          existingSections.push({
            label: '执行事实',
            text: JSON.stringify(info.execution, null, 2),
            language: 'json',
          })
        }
        if (info.producedFile) {
          existingSections.push({ label: '产出文件', text: info.producedFile })
        }
        detail = { sections: this.cappedSections(existingSections) }
      }
      this.updateEvent(
        event,
        {
          status: status === 'error' ? 'error' : 'ok',
          endedAt: at,
          durationMs,
          summary: `${this.redact(run, compactInputSummary(name, args))} · ${info.isError ? '失败' : '完成'} · ${formatDuration(durationMs)}`,
          ...(!detailsEnabled
            ? { hasDetail: false, detailOmittedReason: 'tool_details_disabled' as TimelineOmissionReason }
            : {}),
        },
        detail,
      )
      this.recomputeLiveSummary(run)
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  compactionStart(run: StoredRun, reason: string, at: number): void {
    try {
      const event = this.appendEvent(run, {
        kind: 'compaction',
        label: '上下文压缩',
        startedAt: at,
        status: 'running',
        summary: compactionLabel(reason) + ' · 正在生成历史摘要…',
      })
      run.compactionReason = reason
      run.compactionEventId = event.summary.id
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  compactionEnd(
    run: StoredRun,
    info: {
      ok: boolean
      aborted?: boolean
      error?: string
      summary?: string
      tokensBefore?: number
      tokensAfter?: number
      contextWindow?: number
      auto?: boolean
      reason?: string
    },
    at: number,
  ): void {
    try {
      let event = run.compactionEventId ? this.findEvent(run, run.compactionEventId) : undefined
      if (!event) {
        const created = this.appendEvent(run, {
          kind: 'compaction',
          label: '上下文压缩',
          startedAt: at,
          status: 'running',
          summary: info.reason ?? '上下文压缩',
        })
        event = created
      }
      const status: TimelineEventStatus = info.aborted ? 'stopped' : info.ok ? 'ok' : 'error'
      const durationMs = Math.max(0, at - event.summary.startedAt)
      const reason = compactionLabel(info.reason ?? run.compactionReason)
      const tokens = [
        info.tokensBefore != null ? `压缩前 ${info.tokensBefore}` : null,
        info.tokensAfter != null ? `压缩后约 ${info.tokensAfter}` : null,
        info.contextWindow != null ? `窗口 ${info.contextWindow}` : null,
      ].filter((item): item is string => Boolean(item))
      const sections: TimelineEventSection[] = [
        {
          label: '触发原因',
          text: reason,
        },
        ...(info.ok && info.summary && run.capture.responseBodies
          ? [{ label: '压缩摘要', text: this.redact(run, info.summary) }]
          : []),
        {
          label: '压缩结果',
          text: JSON.stringify(
            {
              ok: info.ok,
              aborted: Boolean(info.aborted),
              error: info.error ? this.redact(run, info.error) : undefined,
              auto: info.auto ?? false,
              reason: info.reason,
              tokensBefore: info.tokensBefore,
              tokensAfter: info.tokensAfter,
              contextWindow: info.contextWindow,
            },
            null,
            2,
          ),
          language: 'json',
        },
      ]
      this.updateEvent(
        event,
        {
          status,
          endedAt: at,
          durationMs,
          summary: info.ok
            ? `${reason}完成${tokens.length ? ' · ' + tokens.join(' · ') : ''}`
            : info.aborted
              ? `${reason}已取消`
              : `${reason}失败：${firstLine(this.redact(run, info.error ?? '未生成摘要'), 80)}`,
        },
        { sections: this.cappedSections(sections) },
      )
      run.compactionReason = undefined
      run.compactionEventId = undefined
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  interactionStart(
    run: StoredRun,
    interactionId: string,
    kind: 'approval' | 'askUser' | 'planApproval' | 'directoryGrant' | 'other',
    payload: unknown,
    at: number,
  ): void {
    try {
      const labels: Record<typeof kind, string> = {
        approval: '审批请求',
        askUser: '向用户提问',
        planApproval: '方案审批',
        directoryGrant: '目录授权',
        other: '用户交互',
      }
      const text = run.capture.toolDetails ? prettyJson(this.serialize(run, payload ?? {})) : ''
      const summary = (() => {
        if (typeof payload === 'object' && payload !== null) {
          const record = payload as Record<string, unknown>
          if (typeof record.command === 'string') return firstLine(record.command, 100)
          if (typeof record.goal === 'string') return firstLine(record.goal, 100)
          if (Array.isArray(record.questions) && record.questions[0]) {
            const first = record.questions[0] as { header?: unknown; question?: unknown }
            return firstLine(String(first.header ?? first.question ?? ''), 100)
          }
        }
        return labels[kind]
      })()
      const event = this.appendEvent(run, {
        kind: 'interaction',
        label: labels[kind],
        startedAt: at,
        status: 'waiting',
        summary: this.redact(run, summary || labels[kind]),
        interactionId,
        ...(run.capture.toolDetails
          ? { detail: { sections: this.cappedSections([{ label: '交互内容', text, language: 'json' }]) } }
          : { detailOmittedReason: 'tool_details_disabled' as TimelineOmissionReason }),
      })
      run.interactionEvents.set(interactionId, event.summary.id)
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  interactionEnd(
    run: StoredRun,
    interactionId: string,
    answer: unknown,
    at: number,
    statusHint?: 'ok' | 'error' | 'stopped',
  ): void {
    try {
      const id = run.interactionEvents.get(interactionId)
      const event = id ? this.findEvent(run, id) : undefined
      if (!event) return
      const durationMs = Math.max(0, at - event.summary.startedAt)
      const existing = event.detail && 'sections' in event.detail ? event.detail.sections.slice() : []
      if (run.capture.toolDetails) {
        existing.push({
          label: '用户答复 / 结果',
          text: prettyJson(serializeRedacted(answer ?? {}, '', run.capture.redactSensitive)),
          language: 'json',
        })
      }
      let status: TimelineEventStatus = statusHint ?? 'ok'
      let summarySuffix = '已答复'
      if (typeof answer === 'object' && answer !== null && 'decision' in answer) {
        const decision = String((answer as { decision?: unknown }).decision ?? '')
        if (decision === 'deny' || decision === 'reject') {
          status = statusHint ?? 'stopped'
          summarySuffix = decision === 'deny' ? '已拒绝' : '方案被拒绝'
        } else if (decision === 'approve') {
          summarySuffix = '已批准'
        } else if (decision === 'once' || decision === 'session') {
          summarySuffix = decision === 'session' ? '本会话允许' : '仅本次允许'
        }
      } else if (typeof answer === 'object' && answer !== null && 'answers' in answer) {
        summarySuffix = '已获得回答'
      } else if (typeof answer === 'object' && answer !== null && 'decision' in answer) {
        summarySuffix = '已处理'
      }
      this.updateEvent(
        event,
        {
          status,
          endedAt: at,
          durationMs,
          summary: `${event.summary.summary} · ${summarySuffix} · ${formatDuration(durationMs)}`,
        },
        run.capture.toolDetails ? { sections: this.cappedSections(existing) } : undefined,
      )
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  directInteractionFail(run: StoredRun, interactionId: string, error: string, at: number): void {
    try {
      const id = run.interactionEvents.get(interactionId)
      const event = id ? this.findEvent(run, id) : undefined
      if (!event) return
      const durationMs = Math.max(0, at - event.summary.startedAt)
      const existing = event.detail && 'sections' in event.detail ? event.detail.sections.slice() : []
      if (run.capture.toolDetails) {
        existing.push({ label: '交互失败', text: this.redact(run, error) })
      }
      this.updateEvent(
        event,
        {
          status: 'error',
          endedAt: at,
          durationMs,
          summary: `${event.summary.label}失败 · ${firstLine(this.redact(run, error), 80)}`,
        },
        run.capture.toolDetails ? { sections: this.cappedSections(existing) } : undefined,
      )
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  httpResponse(run: StoredRun, status: number, at: number): void {
    try {
      const request = this.currentRequest(run)
      if (!request) return
      request.meta.attempts.push({
        at,
        ...(Number.isFinite(status) ? { status } : {}),
        outcome: status >= 400 ? 'error' : 'response',
      })
      request.rev += 1
      if (status >= 400) {
        this.appendEvent(run, {
          kind: 'retry',
          label: '渠道响应异常',
          startedAt: at,
          endedAt: at,
          durationMs: 0,
          status: 'error',
          summary: `HTTP ${status} · 第 ${request.meta.attempts.length} 次响应`,
          requestId: request.meta.id,
          detail: {
            sections: this.cappedSections([
              { label: '请求', text: `第 ${request.meta.id} 次模型请求` },
              { label: 'HTTP 状态', text: String(status) },
              { label: '响应序号', text: `第 ${request.meta.attempts.length} 次响应（同一请求体可能被渠道重试）` },
            ]),
          },
        })
      }
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  retryStart(
    run: StoredRun,
    info: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string },
    at: number,
  ): void {
    try {
      const error = this.redact(run, info.errorMessage)
      const event = this.appendEvent(run, {
        kind: 'retry',
        label: '请求重试',
        startedAt: at,
        status: 'running',
        summary: `第 ${info.attempt}/${info.maxAttempts} 次重试 · 等待 ${formatDuration(info.delayMs)} · ${firstLine(error, 80)}`,
        detail: {
          sections: this.cappedSections([
            { label: '重试信息', text: JSON.stringify({ attempt: info.attempt, maxAttempts: info.maxAttempts, delayMs: info.delayMs }, null, 2), language: 'json' },
            { label: '上次错误', text: error },
          ]),
        },
      })
      run.retryEventId = event.summary.id
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  retryEnd(run: StoredRun, info: { success: boolean; attempt: number; finalError?: string }, at: number): void {
    try {
      const event = run.retryEventId ? this.findEvent(run, run.retryEventId) : undefined
      const durationMs = event ? Math.max(0, at - event.summary.startedAt) : 0
      if (event) {
        const existing = event.detail && 'sections' in event.detail ? event.detail.sections.slice() : []
        if (info.finalError) existing.push({ label: '最终错误', text: this.redact(run, info.finalError) })
        this.updateEvent(
          event,
          {
            status: info.success ? 'ok' : 'error',
            endedAt: at,
            durationMs,
            summary: info.success
              ? `第 ${info.attempt} 次重试成功 · ${formatDuration(durationMs)}`
              : `第 ${info.attempt} 次重试失败${info.finalError ? '：' + firstLine(info.finalError, 80) : ''}`,
          },
          { sections: this.cappedSections(existing) },
        )
        run.retryEventId = undefined
      }
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  appendError(run: StoredRun, message: string, at: number): void {
    try {
      const text = this.redact(run, message)
      this.appendEvent(run, {
        kind: 'error',
        label: '执行异常',
        startedAt: at,
        endedAt: at,
        durationMs: 0,
        status: 'error',
        summary: firstLine(text, 120),
        detail: { sections: this.cappedSections([{ label: '错误信息', text }]) },
      })
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  cancel(run: StoredRun, at: number): void {
    try {
      this.appendEvent(run, {
        kind: 'cancel',
        label: '停止执行',
        startedAt: at,
        endedAt: at,
        durationMs: 0,
        status: 'stopped',
        summary: '收到用户停止请求',
        detail: { sections: this.cappedSections([{ label: '停止请求时间', text: String(at) }]) },
      })
      this.emitChanges(run)
    } catch {
      // ignore
    }
  }

  finish(
    run: StoredRun,
    info: {
      status: TurnStatus
      finishedAt: number
      loopWarnings?: number
      loopStopped?: boolean
      finishedAtExplicit?: number
      usage?: Usage
    },
  ): void {
    try {
      if (run.finished) return
      run.finished = true
      const at = info.finishedAt
      run.finishedAt = at
      run.status = info.status
      // 把仍在进行中的事件闭合，避免结束后时间线仍显示运行中。
      for (const event of run.events) {
        if (event.summary.status === 'running' || event.summary.status === 'waiting') {
          const nextStatus: TimelineEventStatus =
            info.status === 'stopped' ? 'stopped' : info.status === 'failed' ? 'error' : 'ok'
          event.summary.status = nextStatus
          event.summary.endedAt = at
          event.summary.durationMs = Math.max(0, at - event.summary.startedAt)
          event.rev += 1
        }
      }
      if (run.currentRequestId !== undefined) {
        const request = this.currentRequest(run)
        if (request && request.meta.status === 'pending') {
          request.meta.status = info.status === 'stopped' ? 'cancelled' : 'error'
          request.meta.error = '本轮结束前未收到响应'
          request.meta.endedAt = at
          request.meta.durationMs = Math.max(0, at - request.meta.at)
          request.rev += 1
          const pendingEvent = this.findEvent(run, request.requestEventId)
          if (pendingEvent) {
            pendingEvent.summary.status = info.status === 'stopped' ? 'stopped' : 'error'
            pendingEvent.summary.endedAt = at
            pendingEvent.summary.durationMs = request.meta.durationMs
            pendingEvent.rev += 1
          }
        }
        run.currentRequestId = undefined
      }
      const durationMs = Math.max(0, at - run.startedAt)
      const usage = info.usage
      const aggregated = run.requests.map((request) => request.meta.usage).filter((item): item is TimelineRequestUsage => Boolean(item))
      const aggregate = (pick: (usage: TimelineRequestUsage) => number): number =>
        aggregated.reduce((sum, item) => sum + pick(item), 0)
      const input = usage?.input ?? aggregate((item) => item.input)
      const output = usage?.output ?? aggregate((item) => item.output)
      const cacheRead = usage?.cacheRead ?? aggregate((item) => item.cacheRead)
      const cacheWrite = usage?.cacheWrite ?? aggregate((item) => item.cacheWrite)
      const total = usage?.total ?? aggregate((item) => item.total)
      const reasoning =
        usage?.reasoning ?? aggregate((item) => item.reasoning ?? 0)
      const cost = usage?.billing ?? null
      const seenTools = new Set<string>()
      let toolCalls = 0
      for (const event of run.events) {
        if (event.summary.kind !== 'tool_call') continue
        const key = event.summary.toolCallId ?? event.summary.id
        if (!seenTools.has(key)) {
          seenTools.add(key)
          toolCalls += 1
        }
      }
      run.summary = {
        totalDurationMs: durationMs,
        efficiency: {
          ...executionDurations(run.events.map(event => event.summary)),
          loopWarnings: info.loopWarnings ?? 0,
          loopStopped: info.loopStopped ?? false,
        },
        modelRequests: run.requests.length,
        toolCalls,
        inputTokens: input,
        outputTokens: output,
        reasoningTokens: reasoning,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        totalTokens: total,
        cacheHitRate: input + cacheRead + cacheWrite > 0 ? cacheRead / (input + cacheRead + cacheWrite) : null,
        cost,
        status: info.status,
        startedAt: run.startedAt,
        finishedAt: at,
      }
      const endStatus: TimelineEventStatus =
        info.status === 'done' ? 'ok' : info.status === 'stopped' ? 'stopped' : 'error'
      const endLabel =
        info.status === 'done' ? '本轮执行结束' : info.status === 'stopped' ? '本轮执行已停止' : '本轮执行失败'
      this.appendEvent(run, {
        kind: 'run_end',
        label: endLabel,
        startedAt: at,
        endedAt: at,
        durationMs: 0,
        status: endStatus,
        summary: `总耗时 ${formatDuration(durationMs)} · 模型请求 ${run.requests.length} 次 · 工具 ${toolCalls} 次 · ${total} Token`,
        detail: {
          sections: this.cappedSections([
            {
              label: '本轮汇总',
              text: JSON.stringify(
                {
                  status: info.status,
                  durationMs,
                  modelRequests: run.requests.length,
                  toolCalls,
                  inputTokens: input,
                  outputTokens: output,
                  cacheReadTokens: cacheRead,
                  cacheWriteTokens: cacheWrite,
                  totalTokens: total,
                  cost,
                },
                null,
                2,
              ),
              language: 'json',
            },
          ]),
        },
      })
      this.emitChanges(run)
      run.redactionKey = ''
    } catch {
      // ignore
    }
  }

  snapshot(payload: RuntimePayloadMap['getExecutionTimeline']): ExecutionTimeline | null {
    try {
      const run = this.findRun(payload.sessionId, payload.runId)
      if (!run) return null
      const requests: TimelineRequestOverview[] = run.requests.map((request) => {
        const entry = this.payloads.entry(run.sessionId, run.runId, request.meta.id)
        return {
          id: request.meta.id,
          at: request.meta.at,
          status: request.meta.status,
          provider: request.meta.provider,
          modelId: request.meta.modelId,
          ...(request.meta.durationMs !== undefined ? { durationMs: request.meta.durationMs } : {}),
          ...(request.meta.firstTokenMs !== undefined ? { firstTokenMs: request.meta.firstTokenMs } : {}),
          ...(request.meta.usage ? { totalTokens: request.meta.usage.total } : {}),
          hasPayload: Boolean(entry?.json),
        }
      })
      const events = run.events.map((event) => ({ ...event.summary }))
      const now = clampNow(this.now)
      const liveDuration = run.finishedAt !== undefined
        ? Math.max(0, run.finishedAt - run.startedAt)
        : Math.max(0, now - run.startedAt)
      const summary: TimelineRunSummary = {
        ...run.summary,
        ...(run.finishedAt === undefined ? { totalDurationMs: liveDuration } : {}),
      }
      return {
        sessionId: run.sessionId,
        runId: run.runId,
        status: run.status,
        startedAt: run.startedAt,
        ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
        ...(run.finishedAt !== undefined ? { durationMs: liveDuration } : {}),
        model: { ...run.model },
        ...(run.inputPreview ? { inputPreview: run.inputPreview } : {}),
        summary,
        events,
        requests,
        ...(run.truncated ? { truncated: true } : {}),
        updatedAt: clampNow(this.now),
      }
    } catch {
      return null
    }
  }

  eventDetail(payload: RuntimePayloadMap['getTimelineEvent']): TimelineEventDetail | null {
    try {
      const run = this.findRun(payload.sessionId, payload.runId)
      if (!run) return null
      const event = this.findEvent(run, payload.eventId)
      if (!event) return null
      const base: TimelineEventDetail = {
        event: { ...event.summary },
        sections: [],
        ...(event.summary.requestId !== undefined ? { requestId: event.summary.requestId } : {}),
      }
      const detail = event.detail
      if (!detail) return base
      if ('sections' in detail) return { ...base, sections: detail.sections.map((section) => ({ ...section })) }
      const request = run.requests.find((item) => item.meta.id === detail.requestId)
      if (!request) return base
      if (detail.view === 'thinking') {
        const text = request.response?.thinking || request.thinkingStream || '（渠道未提供可展示的思考内容）'
        const limited = capText(text, this.maxSectionChars)
        return {
          ...base,
          requestId: request.meta.id,
          sections: [{ label: '思考内容', text: limited.text, ...(limited.truncated ? { truncated: true } : {}) }],
        }
      }
      if (detail.view === 'response') {
        const text = request.responseJson ? prettyJson(request.responseJson) : '（尚无响应）'
        const limited = capText(text, this.maxSectionChars)
        return {
          ...base,
          requestId: request.meta.id,
          sections: [
            {
              label: '模型响应',
              text: limited.text,
              language: 'json',
              ...(limited.truncated || request.responseTruncated ? { truncated: true } : {}),
            },
          ],
        }
      }
      if (detail.view === 'sources') {
        return {
          ...base,
          requestId: request.meta.id,
          sections: request.sources
            ? [
                {
                  label: '提示词来源分布',
                  text: this.sourcesText(request.sources),
                },
                {
                  label: '统计说明',
                  text: request.sources.note,
                },
              ]
            : [{ label: '提示词来源', text: '本请求未能计算来源分布。' }],
        }
      }
      // request 事件详情：概要 + 参数 + 工具估算，完整视图在请求详情里按需读取。
      const meta = request.meta
      const summarySections: TimelineEventSection[] = [
        {
          label: '请求概要',
          text: JSON.stringify(
            {
              id: meta.id,
              provider: meta.provider,
              modelId: meta.modelId,
              at: new Date(meta.at).toISOString(),
              status: meta.status,
              durationMs: meta.durationMs,
              firstTokenMs: meta.firstTokenMs,
              generationMs: meta.generationMs,
              outputTokensPerSecond: meta.outputTokensPerSecond,
              usage: meta.usage,
              context: meta.context,
              cost: meta.cost,
              attempts: meta.attempts,
            },
            null,
            2,
          ),
          language: 'json',
        },
        {
          label: '请求参数',
          text: JSON.stringify(meta.params, null, 2),
          language: 'json',
        },
      ]
      return { ...base, requestId: meta.id, sections: this.cappedSections(summarySections) }
    } catch {
      return null
    }
  }

  private sourcesText(sources: PromptSourceBreakdown): string {
    const lines = sources.entries.map(
      (entry) =>
        `${PROMPT_SOURCE_LABELS_SAFE[entry.category] ?? entry.category} · ${entry.label}：${entry.chars} 字符 / ≈${entry.estimatedTokens} Token / ${(entry.share * 100).toFixed(1)}%`,
    )
    if (sources.exactPromptTokens !== undefined) {
      lines.push('', `渠道上报输入 Token（含缓存写入/读取）：${sources.exactPromptTokens}`)
    }
    return lines.join('\n')
  }

  requestDetail(payload: RuntimePayloadMap['getTimelineRequest']): TimelineRequestDetail | null {
    try {
      const run = this.findRun(payload.sessionId, payload.runId)
      if (!run) return null
      const request = run.requests.find((item) => item.meta.id === payload.requestId)
      if (!request) return null
      const view: TimelineRequestView = payload.view ?? 'messages'
      const entry = this.payloads.entry(run.sessionId, run.runId, request.meta.id)
      const hasPayload = Boolean(entry?.json)
      const meta: TimelineRequestMeta = {
        ...request.meta,
        ...(entry ? { payloadBytes: entry.bytes } : {}),
        hasPayload,
        ...(hasPayload ? {} : { payloadOmittedReason: request.meta.payloadOmittedReason ?? '请求体超过内存上限或已被淘汰' }),
      }
      const base: TimelineRequestDetail = { meta, view }
      if (view === 'meta') return base
      if (view === 'sources') {
        return {
          ...base,
          ...(request.sources ? { sources: request.sources } : {}),
          ...(request.sources ? { text: this.sourcesText(request.sources) } : {}),
          ...(request.sources ? {} : { text: '本请求未能计算来源分布。', truncated: true }),
        }
      }
      if (view === 'response') {
        const raw = request.responseJson
        if (!raw) return { ...base, text: '尚无响应内容（请求可能仍在进行或未收到响应）。' }
        const text = prettyJson(raw)
        const limited = capText(text, 512 * 1024)
        return {
          ...base,
          text: limited.text,
          ...(limited.truncated || request.responseTruncated ? { truncated: true } : {}),
        }
      }
      if (!entry?.json) {
        return {
          ...base,
          text: '此请求的请求体未保存（超出内存上限或已被淘汰），无法查看消息、工具与参数。',
          truncated: true,
        }
      }
      const rawJson = entry.json
      let parsed: unknown
      try {
        parsed = JSON.parse(rawJson) as unknown
      } catch {
        return { ...base, text: rawJson, truncated: true }
      }
      if (view === 'raw') {
        const pretty = rawJson.length <= 300 * 1024 ? prettyJson(rawJson) : rawJson
        const limited = capText(pretty, 512 * 1024)
        return { ...base, text: limited.text, ...(limited.truncated ? { truncated: true } : {}) }
      }
      if (view === 'params') {
        const text = JSON.stringify(meta.params, null, 2)
        const limited = capText(text, 512 * 1024)
        return { ...base, text: limited.text, ...(limited.truncated ? { truncated: true } : {}) }
      }
      if (view === 'tools') {
        const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
        const tools = Array.isArray(record.tools) ? record.tools : []
        const text = JSON.stringify(tools, null, 2)
        const limited = capText(text, 512 * 1024)
        return { ...base, text: limited.text, ...(limited.truncated ? { truncated: true } : {}) }
      }
      // messages
      let blocks: TimelinePromptBlock[]
      try {
        blocks = promptBlocks(parsed)
      } catch {
        blocks = []
      }
      let remaining = 512 * 1024
      let truncated = false
      const cappedBlocks: TimelinePromptBlock[] = []
      for (const block of blocks) {
        if (remaining <= 0) {
          truncated = true
          break
        }
        const clipped = capText(block.text, Math.min(remaining, this.maxSectionChars))
        remaining -= clipped.text.length
        if (clipped.truncated) truncated = true
        cappedBlocks.push({ label: block.label, text: clipped.text })
      }
      const text = cappedBlocks.map((block) => `【${block.label}】\n${block.text}`).join('\n\n')
      return {
        ...base,
        blocks: cappedBlocks,
        text,
        ...(truncated ? { truncated: true } : {}),
      }
    } catch {
      return null
    }
  }

  diff(payload: RuntimePayloadMap['getTimelineDiff']): TimelineRequestDiff {
    try {
      const run = this.findRun(payload.sessionId, payload.runId)
      if (!run) throw new Error('未找到本轮执行记录')
      const before = run.requests.find((item) => item.meta.id === payload.fromRequestId)
      const after = run.requests.find((item) => item.meta.id === payload.toRequestId)
      if (!before || !after) throw new Error('未找到要对比的模型请求')
      const beforeEntry = this.payloads.entry(run.sessionId, run.runId, before.meta.id)
      const afterEntry = this.payloads.entry(run.sessionId, run.runId, after.meta.id)
      if (!beforeEntry?.json || !afterEntry?.json) {
        throw new Error('对应请求体未保存，无法对比（可能超出内存上限或已被淘汰）')
      }
      const beforeBody = JSON.parse(beforeEntry.json) as unknown
      const afterBody = JSON.parse(afterEntry.json) as unknown
      return buildRequestDiff(
        payload.fromRequestId,
        payload.toRequestId,
        beforeBody,
        afterBody,
        {
          contextTokens: before.meta.context?.tokens ?? null,
          cacheHitRate: cacheHitRate(before.meta.usage),
        },
        {
          contextTokens: after.meta.context?.tokens ?? null,
          cacheHitRate: cacheHitRate(after.meta.usage),
        },
      )
    } catch (error) {
      if (error instanceof Error) throw error
      throw new Error('请求对比失败')
    }
  }

  /** 供测试断言内存边界使用。 */
  debugStats(): { runs: number; events: number; requests: number } {
    return {
      runs: this.runs.length,
      events: this.runs.reduce((sum, run) => sum + run.events.length, 0),
      requests: this.runs.reduce((sum, run) => sum + run.requests.length, 0),
    }
  }

}

// 避免循环 import；标签映射在协议里定义，这里本地保留一份用于纯文本导出。
const PROMPT_SOURCE_LABELS_SAFE: Record<string, string> = {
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

/**
 * 一轮运行的采集句柄：运行时只持有它，不接触存储内部结构。
 * 每个方法都可能被高频调用，统一吞掉异常，保证诊断失败不影响主流程。
 */
export class TimelineRunHandle {
  constructor(
    private readonly store: ExecutionTimelineStore,
    readonly sessionId: string,
    readonly runId: string,
    /** 总开关关闭时返回无操作句柄，运行时不保留任何采集数据。 */
    readonly enabled = true,
  ) {}

  private run(): StoredRun | undefined {
    // 通过私有访问器拿到存储对象；失败时静默跳过。
    return (this.store as unknown as { findRun(sessionId: string, runId?: string): StoredRun | undefined })
      .findRun(this.sessionId, this.runId)
  }

  setModelContext(contextWindow: number): void {
    try {
      const run = this.run()
      if (!run) return
      run.model.contextWindow = contextWindow
      for (const request of run.requests) {
        if (request.meta.context) {
          request.meta.context.window = contextWindow
          request.rev += 1
        }
      }
      this.store.flushRun(this.sessionId, this.runId)
    } catch {
      // ignore
    }
  }

  contextBuilt(info: TimelineContextInfo): void {
    try {
      const run = this.run()
      if (run) this.store.contextBuilt(run, info)
    } catch {
      // ignore
    }
  }

  captureRequest(payload: unknown, apiKey: string, basis: PromptAssemblyBasis): number | undefined {
    try {
      const run = this.run()
      if (!run) return undefined
      return this.store.beginRequest(run, payload, apiKey, basis)
    } catch {
      return undefined
    }
  }

  markFirstToken(at: number): void {
    try {
      const run = this.run()
      if (run) this.store.markFirstToken(run, at)
    } catch {
      // ignore
    }
  }

  thinkingDelta(text: string, at: number): void {
    try {
      const run = this.run()
      if (run) this.store.thinkingDelta(run, text, at)
    } catch {
      // ignore
    }
  }

  completeResponse(
    raw: Parameters<ExecutionTimelineStore['completeResponse']>[1],
    at: number,
  ): void {
    try {
      const run = this.run()
      if (run) this.store.completeResponse(run, raw, at)
    } catch {
      // ignore
    }
  }

  httpResponse(status: number, at: number): void {
    try {
      const run = this.run()
      if (run) this.store.httpResponse(run, status, at)
    } catch {
      // ignore
    }
  }

  retryStart(
    info: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string },
    at: number,
  ): void {
    try {
      const run = this.run()
      if (run) this.store.retryStart(run, info, at)
    } catch {
      // ignore
    }
  }

  retryEnd(info: { success: boolean; attempt: number; finalError?: string }, at: number): void {
    try {
      const run = this.run()
      if (run) this.store.retryEnd(run, info, at)
    } catch {
      // ignore
    }
  }

  fileChanged(changes: ChangedFile[]): void {
    try {
      const run = this.run()
      if (run) this.store.fileChanged(run, changes)
    } catch {
      // ignore
    }
  }

  toolStart(toolCallId: string, name: string, args: unknown, at: number): void {
    try {
      const run = this.run()
      if (run) this.store.toolStart(run, toolCallId, name, args, at)
    } catch {
      // ignore
    }
  }

  toolEnd(
    toolCallId: string,
    name: string,
    args: unknown,
    info: {
      isError?: boolean
      durationMs?: number
      outputSummary?: string
      result?: unknown
      execution?: ToolExecutionFacts
      producedFile?: string
    },
    at: number,
  ): void {
    try {
      const run = this.run()
      if (run) this.store.toolEnd(run, toolCallId, name, args, info, at)
    } catch {
      // ignore
    }
  }

  compactionStart(reason: string, at: number): void {
    try {
      const run = this.run()
      if (run) this.store.compactionStart(run, reason, at)
    } catch {
      // ignore
    }
  }

  compactionEnd(
    info: {
      ok: boolean
      aborted?: boolean
      error?: string
      summary?: string
      tokensBefore?: number
      tokensAfter?: number
      contextWindow?: number
      auto?: boolean
      reason?: string
    },
    at: number,
  ): void {
    try {
      const run = this.run()
      if (run) this.store.compactionEnd(run, info, at)
    } catch {
      // ignore
    }
  }

  interactionStart(
    interactionId: string,
    kind: 'approval' | 'askUser' | 'planApproval' | 'directoryGrant' | 'other',
    payload: unknown,
    at: number,
  ): void {
    try {
      const run = this.run()
      if (run) this.store.interactionStart(run, interactionId, kind, payload, at)
    } catch {
      // ignore
    }
  }

  interactionEnd(
    interactionId: string,
    answer: unknown,
    at: number,
    statusHint?: 'ok' | 'error' | 'stopped',
  ): void {
    try {
      const run = this.run()
      if (run) this.store.interactionEnd(run, interactionId, answer, at, statusHint)
    } catch {
      // ignore
    }
  }

  interactionError(interactionId: string, error: string, at: number): void {
    try {
      const run = this.run()
      if (run) this.store.directInteractionFail(run, interactionId, error, at)
    } catch {
      // ignore
    }
  }

  error(message: string, at: number): void {
    try {
      const run = this.run()
      if (run) this.store.appendError(run, message, at)
    } catch {
      // ignore
    }
  }

  cancel(at: number): void {
    try {
      const run = this.run()
      if (run) this.store.cancel(run, at)
    } catch {
      // ignore
    }
  }

  finish(info: { status: TurnStatus; finishedAt: number; usage?: Usage; loopWarnings?: number; loopStopped?: boolean }): void {
    try {
      const run = this.run()
      if (run) this.store.finish(run, info)
    } catch {
      // ignore
    }
  }
}

export type { AgentContext }

// 同类事件取时间区间并集。交互通常嵌在工具调用内，按交互、模型、工具顺序归属。
export function executionDurations(events: Pick<TimelineEventSummary, 'kind' | 'startedAt' | 'endedAt'>[]) {
  const edges: Array<{ at: number; index: number; delta: number }> = []
  for (const { kind, startedAt, endedAt } of events) {
    const index = ['interaction', 'model_request', 'tool_call'].indexOf(kind)
    if (index < 0 || endedAt === undefined || endedAt <= startedAt) continue
    edges.push({ at: startedAt, index, delta: 1 }, { at: endedAt, index, delta: -1 })
  }
  const active = [0, 0, 0]
  const elapsed = [0, 0, 0]
  let previous = 0
  for (const { at, index, delta } of edges.sort((a, b) => a.at - b.at)) {
    const owner = active.findIndex(count => count > 0)
    if (owner >= 0) elapsed[owner] = elapsed[owner]! + at - previous
    active[index] = active[index]! + delta
    previous = at
  }
  return { interactionMs: elapsed[0]!, modelMs: elapsed[1]!, toolMs: elapsed[2]! }
}
