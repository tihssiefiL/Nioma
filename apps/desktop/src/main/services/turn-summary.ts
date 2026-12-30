import type { Usage } from '@nioma/protocol'

/**
 * 一轮结束时对 Pi 数据的解释。
 *
 * 这两件事看起来只是「读字段」，但错了的症状都不是崩溃，而是「历史恢复了但少
 * 了东西」：思考内容缺一段、token 数对不上。所以单独成模块，用纯函数测。
 */

/** Structural view of Pi's thinking blocks; nothing else is needed here. */
interface ThinkingBlockLike {
  type?: string
  thinking?: string
  redacted?: boolean
}

/**
 * 把一轮里的思考块拼成最终文本。
 *
 * 一轮可能有多段 assistant 消息（每个工具调用段一条），所以要从 `fromIndex`
 * 起把可见 thinking 按顺序接起来；流式片段只作为兜底。
 *
 * redacted 只在「没有任何可读内容」时才成立：provider 可能混着返回过滤块和可见
 * 块，这时候显示可见的部分才是对的。
 */
export function collectThinking(
  messages: readonly unknown[],
  fromIndex: number,
  streamed: string,
): { thinking: string; redacted: boolean } {
  const parts: string[] = []
  let sawRedacted = false

  for (const raw of messages.slice(fromIndex)) {
    const message = raw as { role?: string; content?: unknown }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content as ThinkingBlockLike[]) {
      if (block?.type !== 'thinking') continue
      if (block.redacted) {
        sawRedacted = true
        continue
      }
      const text = typeof block.thinking === 'string' ? block.thinking.trim() : ''
      if (text) parts.push(text)
    }
  }

  const thinking = parts.join('\n\n') || streamed.trim()
  return { thinking, redacted: sawRedacted && !thinking }
}

/**
 * 取「本轮」最后一条正常结束的 assistant 文本。
 *
 * 不能用 Pi 的 `getLastAssistantText()`：它扫的是整个会话，错误/中止轮的
 * assistant 消息会被跳过，于是回填的是**上一轮**的旧回答——用户问 A，气泡
 * 里挂着昨天对 B 的汇报，读起来就是答非所问。这里限定 `fromIndex` 之后
 * （也就是本轮产生的消息），沿用同样的 stopReason 语义：异常收尾且本轮
 * 从未产出文本时返回 undefined，让上层按失败/中止呈现，而不是复述旧话。
 */
export function collectFinalText(
  messages: readonly unknown[],
  fromIndex: number,
): string | undefined {
  for (let i = messages.length - 1; i >= fromIndex; i--) {
    const message = messages[i] as
      | {
          role?: string
          stopReason?: string
          content?: Array<{ type?: string; text?: string }>
        }
      | undefined
    if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) continue
    // 工具调用前的说明不是最终答复：stopReason=toolUse 或带 toolCall 块的 assistant
    // 消息只是中间过程，不能拿来当本轮回复（真实 A1 中 present 前的文本曾因此被误判）。
    const hasToolCall = message.content.some(
      (block) => block?.type === 'toolCall' || block?.type === 'tool_use',
    )
    if (message.stopReason === 'toolUse' || hasToolCall) continue
    const hasText = message.content.some(
      (block) => block?.type === 'text' && (block.text ?? '').trim() !== '',
    )
    // 与 Pi getLastAssistantText 一致：非正常收尾且没有文本的段不算回复。
    if (message.stopReason !== 'stop' && !hasText) continue
    const text = message.content
      .filter((block) => block?.type === 'text')
      .map((block) => block.text ?? '')
      .join('')
      .trim()
    if (text) return text
  }
  return undefined
}

/** Pi 的统计结构里我们真正用到的那几个字段。 */
export interface SessionStatsLike {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
  cost: number
  contextUsage?: {
    tokens: number | null
    contextWindow: number
    percent: number | null
  }
}

/**
 * 把 Pi 的统计翻译成会话日志里的 `usage`。
 *
 * `context` 缺失时整块省略：写成 0 会让「没有数据」看起来像「上下文为空」。
 */
export function toUsage(stats: SessionStatsLike, context: SessionStatsLike['contextUsage']): Usage {
  return {
    ...stats.tokens,
    cost: stats.cost,
    ...(context
      ? {
          context: {
            tokens: context.tokens,
            contextWindow: context.contextWindow,
            percent: context.percent,
          },
        }
      : {}),
  }
}


/**
 * 单轮增量：两次会话累计快照之差。
 *
 * Pi 的 `getSessionStats()` 统计的是整份 transcript 当前分支的累计值；每次 run
 * 都重新打开同一份 transcript，所以同一会话里每轮的累计值会一直增长。账本要的
 * 是「这一轮实际花了多少」，必须与开跑前的快照相减。
 *
 * 字段取非负：回退分支再续跑时累计值可能变小，宁可记 0 也不要把负的用量带进
 * 统计。`context` 用结束时的快照，它描述的是当前上下文占用而不是本轮消耗。
 */
export function subtractUsage(before: Usage, after: Usage): Usage {
  const delta = (a: number, b: number): number => Math.max(0, roundToken(a - b))
  const input = delta(after.input, before.input)
  const output = delta(after.output, before.output)
  const cacheRead = delta(after.cacheRead, before.cacheRead)
  const cacheWrite = delta(after.cacheWrite, before.cacheWrite)
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
    ...(after.cost !== undefined || before.cost !== undefined
      ? { cost: Math.max(0, roundToken((after.cost ?? 0) - (before.cost ?? 0))) }
      : {}),
    ...(after.context ? { context: after.context } : {}),
  }
}

/**
 * 浮点价格相减会留下 0.30000000000000004 这类尾巴；token 都是整数，价格保留
 * 6 位小数足够显示与后续累加。
 */
function roundToken(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : 0
}

/** 本轮最终结果：把 Pi 的 stopReason 与取消意图统一成 Nioma 的终态。 */
export interface RunOutcome {
  status: 'done' | 'failed' | 'stopped'
  errorMessage?: string
  /** Provider 原始 finish_reason（Pi assistant 消息的 rawStopReason）。 */
  rawStopReason?: string
}

/**
 * 判定一轮的真实结束原因。
 *
 * Pi 在 HTTP 400 这类错误上不会抛错，而是写下 stopReason=error 的最后一条
 * assistant 消息；只看 prompt 是否返回会把失败当成完成。
 */
export function classifyRunOutcome(
  messages: readonly unknown[],
  fromIndex: number,
  cancelled: boolean,
): RunOutcome {
  if (cancelled) return { status: 'stopped' }
  for (let i = messages.length - 1; i >= fromIndex; i -= 1) {
    const message = messages[i] as
      | { role?: string; stopReason?: string; errorMessage?: string; rawStopReason?: string }
      | undefined
    if (!message || message.role !== 'assistant') continue
    if (message.stopReason === 'error') {
      return {
        status: 'failed',
        errorMessage:
          typeof message.errorMessage === 'string' && message.errorMessage.trim()
            ? message.errorMessage
            : '模型返回错误',
        ...(typeof message.rawStopReason === 'string' && message.rawStopReason.trim()
          ? { rawStopReason: message.rawStopReason.trim() }
          : {}),
      }
    }
    if (message.stopReason === 'aborted') return { status: 'stopped' }
    break
  }
  return { status: 'done' }
}
