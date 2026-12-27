import { describe, expect, it } from 'vitest'
import {
  sessionMarker,
  verifyEventOrder,
  verifyFinalText,
  verifySessionTranscript,
  type EventSummary,
  type RenderedMessageSnapshot,
} from './benchmark-assertions'

const baseMessages: RenderedMessageSnapshot[] = [
  { id: 'u1', role: 'user', text: '第 1 轮', sessionId: 'sA' },
  { id: 'a1', role: 'assistant', text: '第一轮回答', sessionId: 'sA' },
  { id: 'u2', role: 'user', text: '第 199 轮', sessionId: 'sA' },
  { id: 'a2', role: 'assistant', text: '第 199 轮回答-完整内容-END', sessionId: 'sA' },
]

const baseExpectation = {
  activeSessionId: 'sA',
  targetMessageId: 'a2',
  expectedFinalText: '第 199 轮回答-完整内容-END',
  expectedMessageOrder: baseMessages.map((message) => message.id),
  foreignMarkers: ['SESSION-B-UNIQUE'],
}

describe('verifyFinalText 原始与规范化一致分开', () => {
  it('逐字符一致时 rawEqual 与 normalizedEqual 都为 true', () => {
    const result = verifyFinalText('abc', 'abc')
    expect(result.ok).toBe(true)
    expect(result.rawEqual).toBe(true)
    expect(result.normalizedEqual).toBe(true)
    expect(result.firstDiffIndex).toBeNull()
  })

  it('末尾多一个换行：exact 策略失败，allow-difference 仅 normalized 通过', () => {
    const exact = verifyFinalText('abc\n', 'abc', 'exact')
    expect(exact.ok).toBe(false)
    expect(exact.rawEqual).toBe(false)
    expect(exact.firstDiffIndex).toBe(3)

    const allow = verifyFinalText('abc\n', 'abc', 'allow-difference')
    expect(allow.ok).toBe(true)
    expect(allow.rawEqual).toBe(false)
    expect(allow.normalizedEqual).toBe(true)
    expect(allow.policy).toBe('allow-difference')
  })

  it('末尾少一个换行同样可被区分检测', () => {
    const result = verifyFinalText('abc', 'abc\n', 'allow-difference')
    expect(result.rawEqual).toBe(false)
    expect(result.normalizedEqual).toBe(true)
    expect(result.ok).toBe(true)
  })

  it('中间缺段/重复/乱序都不通过', () => {
    expect(verifyFinalText('abcdef', 'abcXYZdef').ok).toBe(false)
    expect(verifyFinalText('abcabc', 'abc').ok).toBe(false)
    expect(verifyFinalText('abc', 'cba').ok).toBe(false)
  })
})

describe('verifySessionTranscript 正向与反向验证', () => {
  it('正常会话通过', () => {
    const result = verifySessionTranscript(baseMessages, baseExpectation)
    expect(result.ok).toBe(true)
    expect(result.checks.targetMessageIdPresent).toBe(true)
    expect(result.checks.finalTextMatch).toBe(true)
  })

  it('反向：显示错误会话内容（sessionId 不匹配 / 混入其他会话标记）', () => {
    const wrongSession = baseMessages.map((message) => ({ ...message, sessionId: 'sB' }))
    const result = verifySessionTranscript(wrongSession, baseExpectation)
    expect(result.ok).toBe(false)
    expect(result.checks.activeSessionOwnership).toBe(false)

    const mixed = [
      ...baseMessages.slice(0, 3),
      { id: 'x', role: 'user', text: 'SESSION-B-UNIQUE 内容', sessionId: 'sA' },
      ...baseMessages.slice(3),
    ]
    const mixedResult = verifySessionTranscript(mixed, {
      ...baseExpectation,
      expectedMessageOrder: undefined,
    })
    expect(mixedResult.ok).toBe(false)
    expect(mixedResult.checks.noForeignContent).toBe(false)
  })

  it('反向：最后一条消息错误（id 不对）', () => {
    const messages = [...baseMessages.slice(0, 3), { ...baseMessages[3]!, id: 'a-wrong' }]
    const result = verifySessionTranscript(messages, baseExpectation)
    expect(result.ok).toBe(false)
    expect(result.checks.targetIsLastAssistant).toBe(false)
    expect(result.checks.targetMessageIdPresent).toBe(false)
  })

  it('反向：最后一条消息文本错误', () => {
    const messages = [...baseMessages.slice(0, 3), { ...baseMessages[3]!, text: '错误文本' }]
    const result = verifySessionTranscript(messages, baseExpectation)
    expect(result.ok).toBe(false)
    expect(result.checks.finalTextMatch).toBe(false)
    expect(result.text.firstDiffIndex).toBe(0)
  })

  it('反向：缺少中间一段文本', () => {
    const result = verifyFinalText('第 199 轮回答-END', '第 199 轮回答-完整内容-END')
    expect(result.ok).toBe(false)
    expect(result.firstDiffIndex).toBe(10)
  })

  it('反向：重复增量 / 文本顺序反转 / 最后一个增量丢失', () => {
    const expected = '第 199 轮回答-完整内容-END'
    expect(verifyFinalText('第 199 轮回答-完整内容-END第 199 轮回答-完整内容-END', expected).ok).toBe(false)
    expect(verifyFinalText('END-完整内容-第 199 轮回答', expected).ok).toBe(false)
    expect(verifyFinalText('第 199 轮回答-完整内容-', expected).ok).toBe(false)
    expect(verifyFinalText('第 199 轮回答-完整内容-EN', expected).ok).toBe(false)
  })

  it('反向：一次会话切换混入前一个会话内容（消息顺序/数量不一致）', () => {
    const contaminated: RenderedMessageSnapshot[] = [
      { id: 'old-a', role: 'assistant', text: 'SESSION-B-UNIQUE 旧会话内容', sessionId: 'sB' },
      ...baseMessages,
    ]
    const result = verifySessionTranscript(contaminated, baseExpectation)
    expect(result.ok).toBe(false)
    expect(result.checks.noForeignContent).toBe(false)
    expect(result.checks.messageOrderExact).toBe(false)

    const duplicate = [...baseMessages.slice(0, 2), baseMessages[1]!, ...baseMessages.slice(2)]
    const dupResult = verifySessionTranscript(duplicate, baseExpectation)
    expect(dupResult.ok).toBe(false)
    expect(dupResult.checks.noDuplicateMessageIds).toBe(false)
  })

  it('反向：末尾多出或缺少换行可被策略区分', () => {
    const trailingExtra = [...baseMessages.slice(0, 3), { ...baseMessages[3]!, text: '第 199 轮回答-完整内容-END\n' }]
    const exact = verifySessionTranscript(trailingExtra, baseExpectation)
    expect(exact.ok).toBe(false)
    expect(exact.text.rawEqual).toBe(false)
    const allow = verifySessionTranscript(trailingExtra, {
      ...baseExpectation,
      newlinePolicy: 'allow-difference',
    })
    expect(allow.ok).toBe(true)
    expect(allow.text.rawEqual).toBe(false)
    expect(allow.text.normalizedEqual).toBe(true)
  })

  it('会话标记在会话之间唯一', () => {
    const a = sessionMarker('seed-123', 'session-a')
    const b = sessionMarker('seed-123', 'session-b')
    expect(a).not.toBe(b)
    expect(a.startsWith('R14-')).toBe(true)
  })
})

describe('verifyEventOrder 正向与反向验证', () => {
  const events: EventSummary[] = [
    { type: 'run.started', sessionId: 'sA', runId: 'r1' },
    { type: 'run.delta', sessionId: 'sA', runId: 'r1', text: 'a' },
    { type: 'run.tool', sessionId: 'sA', runId: 'r1', toolId: 't1', toolStatus: 'running' },
    { type: 'interaction.requested', sessionId: 'sA', runId: 'r1', interactionId: 'ia1' },
    { type: 'interaction.resolved', sessionId: 'sA', runId: 'r1', interactionId: 'ia1' },
    { type: 'run.tool', sessionId: 'sA', runId: 'r1', toolId: 't1', toolStatus: 'ok' },
    { type: 'run.change', sessionId: 'sA', runId: 'r1' },
    { type: 'run.finished', sessionId: 'sA', runId: 'r1', status: 'done' },
  ]

  it('工具开始/结束、审批与终态顺序正确时通过', () => {
    const result = verifyEventOrder(events, {
      sessionId: 'sA',
      requiredOrder: [
        'tool:t1:running',
        'approval:ia1',
        'approval-resolved:ia1',
        'tool:t1:ok',
        'change',
        'finished:done',
      ],
    })
    expect(result.ok).toBe(true)
  })

  it('反向：文件工具事件缺失', () => {
    const missing = events.filter((event) => event.type !== 'run.change')
    const result = verifyEventOrder(missing, {
      sessionId: 'sA',
      requiredOrder: ['tool:t1:ok', 'change', 'finished:done'],
    })
    expect(result.ok).toBe(false)
    expect(result.missing).toContain('change')
  })

  it('反向：审批事件丢失', () => {
    const missing = events.filter((event) => event.type !== 'interaction.requested')
    const result = verifyEventOrder(missing, {
      sessionId: 'sA',
      requiredOrder: ['tool:t1:running', 'approval:ia1', 'tool:t1:ok'],
    })
    expect(result.ok).toBe(false)
    expect(result.missing).toContain('approval:ia1')
  })

  it('反向：事件顺序反转（结束早于开始）', () => {
    const reversed = [...events].reverse()
    const result = verifyEventOrder(reversed, {
      sessionId: 'sA',
      requiredOrder: ['tool:t1:running', 'tool:t1:ok'],
    })
    expect(result.ok).toBe(false)
    expect(result.outOfOrder).toContain('tool:t1:ok')
  })

  it('取消场景：终态 stopped、取消后无追加内容、无 done 终态', () => {
    const cancelEvents: EventSummary[] = [
      { type: 'run.started', sessionId: 'sA', runId: 'r1' },
      { type: 'run.delta', sessionId: 'sA', runId: 'r1', text: '已输出' },
      { type: 'run.finished', sessionId: 'sA', runId: 'r1', status: 'stopped' },
    ]
    const ok = verifyEventOrder(cancelEvents, {
      sessionId: 'sA',
      requiredOrder: ['finished:stopped'],
      cancel: { stoppedRunId: 'r1', forbiddenText: 'CANCEL-AFTER' },
    })
    expect(ok.ok).toBe(true)

    const leaked = [
      ...cancelEvents,
      { type: 'run.delta', sessionId: 'sA', runId: 'r1', text: 'CANCEL-AFTER 不应出现' },
    ]
    expect(
      verifyEventOrder(leaked, {
        sessionId: 'sA',
        requiredOrder: ['finished:stopped'],
        cancel: { stoppedRunId: 'r1', forbiddenText: 'CANCEL-AFTER' },
      }).cancelOk,
    ).toBe(false)

    const wrongStatus = cancelEvents.map((event) =>
      event.type === 'run.finished' ? { ...event, status: 'done' } : event,
    )
    expect(
      verifyEventOrder(wrongStatus, {
        sessionId: 'sA',
        requiredOrder: ['finished:done'],
        cancel: { stoppedRunId: 'r1', forbiddenText: 'CANCEL-AFTER' },
      }).cancelOk,
    ).toBe(false)
  })
})
