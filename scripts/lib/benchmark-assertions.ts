/**
 * 桌面性能评测的正确性断言（第十四轮）。
 *
 * 只做「可独立验证的严格比较」，不允许仅凭非空/包含关键词判定通过：
 * - 每次会话生成唯一随机标记，验证目标消息属于当前会话、文本完整一致；
 * - 原始字符一致与规范化一致分开记录，末尾换行策略显式声明；
 * - 事件顺序校验工具开始/结束、审批、终态与取消语义；
 * - 反向验证测试保证这些断言能发现错误会话、缺段、重复、乱序、丢失事件。
 */

import { createHash } from 'node:crypto'

/** 为一次会话生成独立、可验证的随机标记（不会被其他会话偶然命中）。 */
export function sessionMarker(seed: string, sessionId: string): string {
  const digest = createHash('sha256').update(`${seed}|${sessionId}`).digest('hex').slice(0, 12)
  return `R14-${digest}`
}

export type TrailingNewlinePolicy = 'exact' | 'allow-difference'

export interface TextVerification {
  ok: boolean
  /** 逐字符完全一致。 */
  rawEqual: boolean
  /** 仅做 CRLF→LF 与末尾换行统一后的比较结果。 */
  normalizedEqual: boolean
  policy: TrailingNewlinePolicy
  expectedChars: number
  actualChars: number
  firstDiffIndex: number | null
  reason: string | null
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function stripTrailingNewlines(text: string): string {
  return normalizeNewlines(text).replace(/\n+$/, '')
}

/**
 * 比较流式/最终文本。
 * `rawEqual` 与 `normalizedEqual` 必须分开报告；`ok` 依据显式声明的末尾换行策略。
 */
export function verifyFinalText(
  actual: string,
  expected: string,
  policy: TrailingNewlinePolicy = 'exact',
): TextVerification {
  const rawEqual = actual === expected
  const normalizedEqual =
    policy === 'exact'
      ? rawEqual
      : stripTrailingNewlines(actual) === stripTrailingNewlines(expected)
  const minLength = Math.min(actual.length, expected.length)
  let firstDiffIndex: number | null = null
  if (!rawEqual) {
    for (let i = 0; i < minLength; i += 1) {
      if (actual[i] !== expected[i]) {
        firstDiffIndex = i
        break
      }
    }
    if (firstDiffIndex === null) firstDiffIndex = minLength
  }
  let reason: string | null = null
  if (!normalizedEqual) {
    if (!rawEqual && firstDiffIndex !== null) {
      reason = `文本在第 ${firstDiffIndex} 个字符处不同（期望 ${expected.length} 字符，实际 ${actual.length} 字符）`
    } else {
      reason = `文本不一致（期望 ${expected.length} 字符，实际 ${actual.length} 字符）`
    }
  }
  return {
    ok: normalizedEqual,
    rawEqual,
    normalizedEqual,
    policy,
    expectedChars: expected.length,
    actualChars: actual.length,
    firstDiffIndex,
    reason,
  }
}

export interface RenderedMessageSnapshot {
  id: string
  role: string
  text: string
  /** 若 UI/日志能给出会话归属，必须与 activeSessionId 一致。 */
  sessionId?: string
  turnId?: string
}

export interface TranscriptExpectation {
  activeSessionId: string
  /** 最后一条消息必须等于这条目标消息。 */
  targetMessageId: string
  expectedFinalText: string
  newlinePolicy?: TrailingNewlinePolicy
  /** 期望出现的消息 id 顺序（可省略；给出时严格比较，防止缺段/重复/乱序）。 */
  expectedMessageOrder?: string[]
  /** 其他会话的独有标记，任何一条出现在当前渲染/文本中即判定串会话。 */
  foreignMarkers?: string[]
}

export interface TranscriptVerification {
  ok: boolean
  checks: {
    activeSessionOwnership: boolean
    targetMessageIdPresent: boolean
    targetIsLastAssistant: boolean
    finalTextMatch: boolean
    noForeignContent: boolean
    messageOrderExact: boolean
    noDuplicateMessageIds: boolean
  }
  text: TextVerification
  reasons: string[]
}

/**
 * 验证切换会话/结束后渲染的历史与最终文本。
 *
 * 与旧版 `finalText.includes(...) || finalText.length > 0` 不同，这里要求：
 * 消息归属当前会话、目标消息 id 精确匹配、最终文本逐字符（或显式声明的换行
 * 归一化）一致、不含其他会话标记、消息序列无缺失/重复/乱序。
 */
export function verifySessionTranscript(
  rendered: RenderedMessageSnapshot[],
  expectation: TranscriptExpectation,
): TranscriptVerification {
  const reasons: string[] = []
  const ownership = rendered.every(
    (message) => message.sessionId === undefined || message.sessionId === expectation.activeSessionId,
  )
  if (!ownership) reasons.push('存在不属于当前会话的消息')

  const ids = rendered.map((message) => message.id)
  const noDuplicateMessageIds = new Set(ids).size === ids.length
  if (!noDuplicateMessageIds) reasons.push('渲染消息 id 存在重复')

  const targetIndex = rendered.findIndex((message) => message.id === expectation.targetMessageId)
  const targetMessageIdPresent = targetIndex >= 0
  if (!targetMessageIdPresent) reasons.push('目标消息 id 未出现在当前会话渲染结果中')

  const assistantMessages = rendered.filter((message) => message.role === 'assistant')
  const lastAssistant = assistantMessages[assistantMessages.length - 1]
  const targetIsLastAssistant = Boolean(lastAssistant && lastAssistant.id === expectation.targetMessageId)
  if (!targetIsLastAssistant) reasons.push('最后一条助手消息不是目标消息')

  const actualFinalText = lastAssistant?.text ?? ''
  const text = verifyFinalText(
    actualFinalText,
    expectation.expectedFinalText,
    expectation.newlinePolicy ?? 'exact',
  )
  if (!text.ok) reasons.push(text.reason ?? '最终文本不一致')

  const forbidden = expectation.foreignMarkers ?? []
  const joined = rendered.map((message) => message.text).join('\n')
  const noForeignContent =
    !forbidden.some((marker) => marker.length > 0 && joined.includes(marker)) &&
    rendered.every(
      (message) => message.sessionId === undefined || message.sessionId === expectation.activeSessionId,
    )
  if (!noForeignContent) reasons.push('检测到其他会话内容混入当前会话')

  let messageOrderExact = true
  if (expectation.expectedMessageOrder) {
    const expected = expectation.expectedMessageOrder
    if (expected.length !== ids.length) {
      messageOrderExact = false
      reasons.push(`消息数量不一致（期望 ${expected.length}，实际 ${ids.length}）`)
    } else {
      for (let i = 0; i < expected.length; i += 1) {
        if (expected[i] !== ids[i]) {
          messageOrderExact = false
          reasons.push(`消息顺序在第 ${i} 条不一致（期望 ${expected[i]}，实际 ${ids[i]}）`)
          break
        }
      }
    }
  }

  const checks = {
    activeSessionOwnership: ownership,
    targetMessageIdPresent,
    targetIsLastAssistant,
    finalTextMatch: text.ok,
    noForeignContent,
    messageOrderExact,
    noDuplicateMessageIds,
  }
  return { ok: Object.values(checks).every(Boolean), checks, text, reasons }
}

export type EventSummary = {
  type: string
  sessionId?: string
  runId?: string
  toolId?: string
  toolStatus?: string
  interactionId?: string
  status?: string
  text?: string
}

export interface EventOrderExpectation {
  sessionId: string
  /** 必须按给定顺序出现的关键事件标签（子序列匹配）。 */
  requiredOrder: string[]
  /** 取消场景：终态必须为 stopped，且取消后不得再出现该标记。 */
  cancel?: { stoppedRunId: string; forbiddenText: string }
}

export interface EventOrderVerification {
  ok: boolean
  missing: string[]
  outOfOrder: string[]
  cancelOk: boolean
  reasons: string[]
}

/** 把事件压缩成标签，便于精确做顺序断言。 */
export function eventLabel(event: EventSummary): string {
  switch (event.type) {
    case 'run.tool':
      return `tool:${event.toolId ?? '?'}:${event.toolStatus ?? '?'}`
    case 'interaction.requested':
      return `approval:${event.interactionId ?? '?'}`
    case 'interaction.resolved':
      return `approval-resolved:${event.interactionId ?? '?'}`
    case 'run.finished':
      return `finished:${event.status ?? '?'}`
    case 'run.delta':
      return `delta:${event.text ?? ''}`
    case 'run.change':
      return 'change'
    case 'context.compacted':
      return `compacted:${event.status ?? 'ok'}`
    default:
      return event.type
  }
}

/**
 * 校验关键事件顺序（工具开始→结束、审批、终态等）与取消语义。
 * 要求出现的事件必须同时满足顺序（子序列匹配，允许中间有增量/其他事件）。
 */
export function verifyEventOrder(
  events: EventSummary[],
  expectation: EventOrderExpectation,
): EventOrderVerification {
  const scoped = events.filter((event) => !event.sessionId || event.sessionId === expectation.sessionId)
  const labels = scoped.map(eventLabel)
  const missing: string[] = []
  const outOfOrder: string[] = []
  let cursor = 0
  for (const required of expectation.requiredOrder) {
    const found = labels.indexOf(required, cursor)
    if (found < 0) {
      if (labels.includes(required)) outOfOrder.push(required)
      else missing.push(required)
    } else {
      cursor = found + 1
    }
  }
  let cancelOk = true
  if (expectation.cancel) {
    const stopIndex = labels.findIndex((label) => label === 'finished:stopped')
    if (stopIndex < 0) {
      cancelOk = false
    }
    const stoppedRun = scoped.find(
      (event) => event.type === 'run.finished' && event.runId === expectation.cancel?.stoppedRunId,
    )
    if (!stoppedRun || stoppedRun.status !== 'stopped') cancelOk = false
    if (events.some((event) => typeof event.text === 'string' && event.text.includes(expectation.cancel.forbiddenText))) {
      cancelOk = false
    }
    // 取消后不允许出现 done 终态
    if (labels.slice(Math.max(0, stopIndex)).includes('finished:done')) cancelOk = false
  }
  const reasons: string[] = []
  if (missing.length > 0) reasons.push(`缺少关键事件：${missing.join(', ')}`)
  if (outOfOrder.length > 0) reasons.push(`关键事件顺序错误：${outOfOrder.join(', ')}`)
  if (!cancelOk) reasons.push('取消语义不正确（终态非 stopped、取消后仍追加内容或出现完成状态）')
  return {
    ok: missing.length === 0 && outOfOrder.length === 0 && cancelOk,
    missing,
    outOfOrder,
    cancelOk,
    reasons,
  }
}
