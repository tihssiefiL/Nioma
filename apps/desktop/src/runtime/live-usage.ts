import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Usage } from '@nioma/protocol'

// 与 Pi estimateTokens 的文本算法一致。增量先累计字符，避免逐片取整放大用量。
const estimate = (chars: number) => Math.ceil(chars / 4)

export class LiveUsage {
  private confirmed = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  private pending = { text_delta: 0, thinking_delta: 0, toolcall_delta: 0 }
  private reasoning = 0
  private approximate = false
  private calls = 0
  private results = 0
  private generating = false
  private lastSent = -Infinity

  constructor(private readonly windowSize: number, private context: number, private readonly send: (usage: Usage) => void) {}

  compact(tokens: number) {
    this.context = tokens
    this.publish()
  }

  append(tokens: number, tool: boolean) {
    this.context += tokens
    if (tool) this.results += tokens
    this.publish()
  }

  start() {
    this.generating = true
    this.publish()
  }

  delta(kind: keyof LiveUsage['pending'], chars: number, now: number) {
    this.pending[kind] += chars
    if (now - this.lastSent < 250) return
    this.lastSent = now
    this.publish()
  }

  finish(message: Pick<AssistantMessage, 'usage' | 'content'>) {
    const { usage, content } = message
    let thinking = 0
    for (const block of content) {
      if (block.type === 'thinking') thinking += block.thinking.length
      if (block.type === 'toolCall') this.calls += estimate(block.name.length + JSON.stringify(block.arguments).length)
    }
    // 部分适配器将缺失的 reasoning 填成 0，存在可见思考时仍有可用的估算依据。
    this.reasoning += usage.reasoning || estimate(thinking)
    if (!usage.reasoning && thinking) this.approximate = true
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) this.confirmed[key] += usage[key]
    const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite
    this.context = tokens || this.context + this.outputEstimate()
    this.generating = false
    this.pending = { text_delta: 0, thinking_delta: 0, toolcall_delta: 0 }
    this.publish()
  }

  private outputEstimate() {
    return estimate(this.pending.text_delta + this.pending.thinking_delta + this.pending.toolcall_delta)
  }

  breakdown() {
    const reasoning = this.reasoning + estimate(this.pending.thinking_delta)
    const calls = this.calls + estimate(this.pending.toolcall_delta)
    return {
      ...(reasoning ? { reasoning, reasoningEstimated: this.approximate || !!this.pending.thinking_delta } : {}),
      ...(calls ? { toolCallEstimate: calls } : {}),
      ...(this.results ? { toolResultEstimate: this.results } : {}),
    }
  }

  private publish() {
    const pending = this.outputEstimate()
    const tokens = this.context + pending
    const { cacheRead, cacheWrite } = this.confirmed
    // 每次模型请求都会再次读取上下文。服务端返回后用实际输入与缓存拆分替代暂估。
    const input = this.confirmed.input + (this.generating ? this.context : 0)
    const output = this.confirmed.output + pending
    this.send({
      live: true, estimated: this.generating, input, output, cacheRead, cacheWrite,
      total: input + output + cacheRead + cacheWrite,
      context: { tokens, contextWindow: this.windowSize, percent: this.windowSize > 0 ? tokens / this.windowSize * 100 : null },
      ...this.breakdown(),
    })
  }
}
