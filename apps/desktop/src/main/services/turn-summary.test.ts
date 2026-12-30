import { describe, expect, it } from 'vitest'
import {
  classifyRunOutcome,
  collectFinalText,
  collectThinking,
  subtractUsage,
  toUsage,
  type SessionStatsLike,
} from './turn-summary'

const stats: SessionStatsLike = {
  tokens: { input: 100, output: 20, cacheRead: 60, cacheWrite: 5, total: 185 },
  cost: 0.01,
}

describe('collectThinking', () => {
  it('joins visible thinking across tool-call segments in order', () => {
    const messages = [
      { role: 'user', content: 'ignored' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '先看目录' }] },
      { role: 'assistant', content: [{ type: 'text', text: '跑一下测试' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '再看日志' }] },
    ]

    expect(collectThinking(messages, 0, '')).toEqual({
      thinking: '先看目录\n\n再看日志',
      redacted: false,
    })
  })

  it('only reads messages after the turn baseline', () => {
    const messages = [
      { role: 'assistant', content: [{ type: 'thinking', thinking: '上一轮' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '这一轮' }] },
    ]

    expect(collectThinking(messages, 1, '').thinking).toBe('这一轮')
  })

  it('falls back to the streamed text when no block survived', () => {
    expect(collectThinking([], 0, '流式里的思考')).toEqual({
      thinking: '流式里的思考',
      redacted: false,
    })
  })

  it('reports redacted only when nothing readable remains', () => {
    const onlyRedacted = [{ role: 'assistant', content: [{ type: 'thinking', redacted: true }] }]
    expect(collectThinking(onlyRedacted, 0, '')).toEqual({ thinking: '', redacted: true })

    // 可见块与过滤块混在一起：显示可见的部分，不标成 redacted。
    const mixed = [
      {
        role: 'assistant',
        content: [{ type: 'thinking', redacted: true }, { type: 'thinking', thinking: '看得到' }],
      },
    ]
    expect(collectThinking(mixed, 0, '')).toEqual({ thinking: '看得到', redacted: false })
  })

  it('ignores non-assistant and malformed blocks', () => {
    const messages = [
      { role: 'user', content: [{ type: 'thinking', thinking: '用户不会思考' }] },
      { role: 'assistant', content: 'not-an-array' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    ]

    expect(collectThinking(messages, 0, '')).toEqual({ thinking: '', redacted: false })
  })
})

describe('toUsage', () => {
  it('carries token totals, cost and context', () => {
    expect(toUsage(stats, { tokens: 185, contextWindow: 128_000, percent: 0.14 })).toEqual({
      input: 100,
      output: 20,
      cacheRead: 60,
      cacheWrite: 5,
      total: 185,
      cost: 0.01,
      context: { tokens: 185, contextWindow: 128_000, percent: 0.14 },
    })
  })

  it('omits context entirely when it is unknown, instead of writing zeros', () => {
    const usage = toUsage(stats, undefined)
    expect(usage).not.toHaveProperty('context')
    expect(usage).toMatchObject({ total: 185, cost: 0.01 })
  })
})

describe('collectFinalText', () => {
  const oldReply = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '上一轮的旧回答' }] }
  const errored = { role: 'assistant', stopReason: 'error', content: [], errorMessage: '429' }
  const aborted = { role: 'assistant', stopReason: 'aborted', content: [] }
  const normal = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '本轮回答' }] }

  it('本轮没有文本时不回填上一轮的旧回答', () => {
    const messages = [oldReply, { role: 'user', content: '新问题' }, errored, aborted]
    // baseline 指向 user 消息：本轮只产生了 error/aborted 的空消息。
    expect(collectFinalText(messages, 1)).toBeUndefined()
  })

  it('取本轮最后一条正常结束的回复', () => {
    const messages = [oldReply, { role: 'user', content: '新问题' }, normal]
    expect(collectFinalText(messages, 1)).toBe('本轮回答')
  })

  it('工具调用前的说明文本不算最终答复（F10）', () => {
    const preTool = {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [
        { type: 'text', text: '我先运行测试，马上完成。' },
        { type: 'toolCall', id: 'c1', name: 'bash' },
      ],
    }
    expect(collectFinalText([{ role: 'user', content: '修一下' }, preTool], 0)).toBeUndefined()
    // 即使 stopReason 缺失，带 toolCall 块的 assistant 段也不是最终答复。
    expect(
      collectFinalText(
        [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '中间说明' },
              { type: 'toolCall', id: 'c2', name: 'present' },
            ],
          },
        ],
        0,
      ),
    ).toBeUndefined()
  })

  it('本轮多段时取最后一段的文本', () => {
    const messages = [
      oldReply,
      { role: 'user', content: '新问题' },
      normal,
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '收尾补充' }] },
    ]
    expect(collectFinalText(messages, 1)).toBe('收尾补充')
  })
})


describe('classifyRunOutcome', () => {
  const oldReply = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '上一轮' }] }
  const normal = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '本轮回答' }] }

  it('把 stopReason=error 判定为 failed 并带回原因', () => {
    const errored = { role: 'assistant', stopReason: 'error', content: [], errorMessage: '400 Bad Request' }
    expect(classifyRunOutcome([oldReply, { role: 'user' }, errored], 1, false)).toEqual({
      status: 'failed',
      errorMessage: '400 Bad Request',
    })
  })

  it('重试后以最终消息为准', () => {
    const errored = { role: 'assistant', stopReason: 'error', content: [], errorMessage: '429' }
    expect(classifyRunOutcome([errored, normal], 0, false)).toEqual({ status: 'done' })
  })

  it('取消优先于其它结束原因', () => {
    expect(classifyRunOutcome([normal], 0, true)).toEqual({ status: 'stopped' })
  })

  it('aborted 归为 stopped，旧轮的异常不污染本轮', () => {
    const aborted = { role: 'assistant', stopReason: 'aborted', content: [] }
    expect(classifyRunOutcome([oldReply, aborted], 1, false)).toEqual({ status: 'stopped' })
    expect(classifyRunOutcome([oldReply, { role: 'user' }, normal], 1, false)).toEqual({
      status: 'done',
    })
  })
})

describe('subtractUsage', () => {
  const make = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  })

  it('returns only what the turn added on top of the previous cumulative snapshot', () => {
    const before = make(100, 20, 60, 5)
    const after = make(260, 70, 170, 15)
    expect(subtractUsage(before, after)).toEqual({
      input: 160,
      output: 50,
      cacheRead: 110,
      cacheWrite: 10,
      total: 330,
    })
  })

  it('keeps the latest context snapshot and drops cost unless known', () => {
    const context = { tokens: 500, contextWindow: 128_000, percent: 0.39 }
    const before = { ...make(10, 5), cost: 0.01 }
    const after = { ...make(30, 12), cost: 0.03, context }
    expect(subtractUsage(before, after)).toMatchObject({
      total: 27,
      cost: 0.02,
      context,
    })
    expect(subtractUsage(make(1, 1), make(2, 2))).not.toHaveProperty('cost')
    expect(subtractUsage(make(1, 1), make(2, 2))).not.toHaveProperty('context')
  })

  it('never produces negative usage when a rewind makes the cumulative total shrink', () => {
    const before = make(500, 100, 400, 10)
    const after = make(80, 30, 50, 5)
    expect(subtractUsage(before, after)).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    })
  })
})
