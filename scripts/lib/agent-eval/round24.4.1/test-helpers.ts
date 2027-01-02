/**
 * Round 24.4.1 测试辅助：按用户消息文本选择的脚本化 Mock Responder。
 */
import type {
  MockStepContext,
  Round2441MockResponder,
  Round2441MockStep,
} from './mock-provider'

function lastUserText(messages: Array<Record<string, unknown>>): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const content = message.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
            return String((block as { text?: unknown }).text ?? '')
          }
          return ''
        })
        .join('')
    }
  }
  return ''
}

/**
 * 按用户输入（前缀/包含匹配）维护独立步骤游标；压缩摘要请求单独返回摘要文本。
 * 用于同一会话多轮 prompt 各自有确定脚本序列的场景。
 */
export function createLabeledResponder(
  scripts: Record<string, Round2441MockStep[]>,
  options: { fallback?: Round2441MockStep; summaryText?: string } = {},
): Round2441MockResponder {
  const cursors = new Map<string, number>()
  const keys = Object.keys(scripts).sort((a, b) => b.length - a.length)
  return (ctx: MockStepContext): Round2441MockStep => {
    if (
      /summar(i[sz]|y)|compaction|<conversation>|摘要/i.test(ctx.raw) &&
      ctx.tools.length === 0
    ) {
      return { type: 'text', text: options.summaryText ?? 'SUMMARY_FROM_MOCK 压缩摘要内容' }
    }
    const userText = lastUserText(ctx.messages)
    const key = keys.find((candidate) => userText.includes(candidate)) ?? '__fallback__'
    const steps = scripts[key]
    if (!steps || steps.length === 0) {
      return options.fallback ?? { type: 'text', text: `ACK:${userText.slice(0, 20)}` }
    }
    const index = cursors.get(key) ?? 0
    cursors.set(key, index + 1)
    return steps[Math.min(index, steps.length - 1)]!
  }
}
