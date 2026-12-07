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
