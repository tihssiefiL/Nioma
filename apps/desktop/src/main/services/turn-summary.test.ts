import { describe, expect, it } from 'vitest'
import {
  classifyRunOutcome,
  collectFinalText,
  collectThinking,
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
