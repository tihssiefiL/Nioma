import { createHash } from 'node:crypto'
import type { AgentMessage, AgentTurnContext } from '@earendil-works/pi-agent-core'

type Batch = {
  message: Pick<AgentTurnContext['message'], 'content'>
  toolResults: AgentTurnContext['toolResults']
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// 只用于识别静态探查，绝不用于授权、跳过执行或复用命令结果。
function inspection(name: string, args: Record<string, unknown>): boolean {
  if (['read', 'grep', 'find', 'ls'].includes(name)) return true
  if (name !== 'bash' || typeof args.command !== 'string') return false
  const command = args.command
  if (/[\n\r<>`$()\\]/.test(command)) return false
  return command.split(/&&|[;|]/).every(part =>
    /^\s*(?:(?:cd|grep|rg|ls|cat|head|wc|echo)\s+|sed\s+-n\s+['"]?\d+(?:,\d+)?p['"]?\s+)/.test(part) &&
    !/--pre\b|--hostname-bin/.test(part))
}

const polling = /轮询|监控|定时检查|(?:重复|反复)(?:执行|读取|运行|查询|检查)|每隔|每\d+秒|\b(?:poll|monitor|repeat|watch)\b/i

/** 每个 run 一份。按模型发起顺序匹配，工具并行完成的顺序不影响周期。 */
export class ToolLoop {
  private history: string[] = []
  private hints = new Map<string, { compact: boolean; text: string }>()
  private exempt = false
  stopped = false
  warnings = 0

  constructor(input: string) {
    this.steer(input)
  }

  steer(input: string): void {
    this.history = []
    this.hints.clear()
    this.exempt = input.split(/[。！？\n]/).some(line =>
      polling.test(line) && !/不得|禁止|不要|避免|无需|不能|do not/i.test(line))
  }

  observe({ message, toolResults }: Batch): void {
    const calls = message.content.filter(part => part.type === 'toolCall')
    const results = new Map(toolResults.map(result => [result.toolCallId, result]))
    const fingerprints: string[] = []
    if (this.exempt || !calls.length || calls.length !== results.size) {
      this.history = []
      return
    }
    for (const call of calls) {
      const result = results.get(call.id)
      if (!result || !inspection(call.name, call.arguments) || result.content.some(p => p.type !== 'text')) {
        this.history = []
        return
      }
      // 工具守卫的追加提醒不是命令输出，不能让计数器自身打断周期。
      const content = result.content.filter((p, i) =>
        !(i > 0 && p.type === 'text' && p.text.startsWith('\n\n[系统提醒]')))
      fingerprints.push(digest([call.name, call.arguments, result.isError, content]))
    }
    const h = this.history
    h.push(digest(fingerprints))
    if (h.length > 64) h.shift()
    for (let period = 1; period <= Math.min(8, Math.floor(h.length / 3)); period++) {
      let n = period
      while (n < h.length && h.at(-1 - n) === h.at(-1 - n + period)) n++
      const count = Math.floor(n / period)
      if (count < 3) continue
      this.stopped = count >= 8
      const warn = !this.stopped && n % period === 0
      if (warn) this.warnings++
      const text = '[系统提醒] 相同探查和结果已重复 ' + count + ' 次（每周期 ' + period +
        ' 轮）。请直接使用已有结果，或改变方法。重复到 8 次将停止本轮。'
      for (const result of toolResults) {
        this.hints.set(result.toolCallId + ':' + result.timestamp, {
          compact: count >= 5 && !result.isError,
          text: warn && result === toolResults.at(-1) ? text : '',
        })
      }
      return
    }
  }

  // 只修改发给模型的上下文，保留 Pi 历史、执行详情及命令原文。
  context(messages: AgentMessage[]): AgentMessage[] {
    if (!this.hints.size) return messages
    return messages.map(m => {
      if (m.role !== 'toolResult') return m
      const hint = this.hints.get(m.toolCallId + ':' + m.timestamp)
      if (!hint) return m
      const content = hint.compact ? [{ type: 'text' as const, text: '输出与此前一致，已省略。' }] : [...m.content]
      if (hint.text) content.push({ type: 'text', text: hint.text })
      return { ...m, content }
    })
  }
}
