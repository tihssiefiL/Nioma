/**
 * 性能评测断言的反向验证（第十四轮）。
 *
 * 构造错误样本（错误会话、错误末尾消息、缺段、重复增量、顺序反转、最后增量
 * 缺失、会话切换混入、文件工具事件缺失、审批事件丢失、末尾换行差异），确认
 * 断言能全部检出；同时包含正向对照组，避免断言永远失败。
 * 输出 JSON 可直接归档到 round14/benchmark-integrity.json。
 */
import {
  sessionMarker,
  verifyEventOrder,
  verifyFinalText,
  verifySessionTranscript,
  type EventSummary,
  type RenderedMessageSnapshot,
} from './lib/benchmark-assertions'

const expectedText = '第 199 轮回答-完整内容-END'
const messages: RenderedMessageSnapshot[] = [
  { id: 'u1', role: 'user', text: '第 1 轮', sessionId: 'sA' },
  { id: 'a1', role: 'assistant', text: '第一轮回答', sessionId: 'sA' },
  { id: 'u2', role: 'user', text: '第 199 轮', sessionId: 'sA' },
  { id: 'a2', role: 'assistant', text: expectedText, sessionId: 'sA' },
]
const baseExpectation = {
  activeSessionId: 'sA',
  targetMessageId: 'a2',
  expectedFinalText: expectedText,
  expectedMessageOrder: messages.map((message) => message.id),
  foreignMarkers: ['SESSION-B-UNIQUE'],
}
const events: EventSummary[] = [
  { type: 'run.started', sessionId: 'sA', runId: 'r1' },
  { type: 'run.tool', sessionId: 'sA', runId: 'r1', toolId: 't1', toolStatus: 'running' },
  { type: 'interaction.requested', sessionId: 'sA', runId: 'r1', interactionId: 'ia1' },
  { type: 'interaction.resolved', sessionId: 'sA', runId: 'r1', interactionId: 'ia1' },
  { type: 'run.tool', sessionId: 'sA', runId: 'r1', toolId: 't1', toolStatus: 'ok' },
  { type: 'run.change', sessionId: 'sA', runId: 'r1' },
  { type: 'run.finished', sessionId: 'sA', runId: 'r1', status: 'done' },
]

interface CaseResult {
  name: string
  detected: boolean
  expectedDetection: boolean
  reasons: string[]
}

const cases: CaseResult[] = []
function push(name: string, result: { ok: boolean; reasons: string[] }, expectedDetection: boolean): void {
  cases.push({ name, detected: !result.ok, expectedDetection, reasons: result.reasons })
}

// 正向对照
{
  const result = verifySessionTranscript(messages, baseExpectation)
  const eventResult = verifyEventOrder(events, {
    sessionId: 'sA',
    requiredOrder: ['tool:t1:running', 'approval:ia1', 'tool:t1:ok', 'change', 'finished:done'],
  })
  cases.push({
    name: '正向：正确会话与完整事件顺序应通过',
    detected: !(result.ok && eventResult.ok),
    expectedDetection: false,
    reasons: [...result.reasons, ...eventResult.reasons],
  })
}

// 反向验证
{
  const r = verifySessionTranscript(
    messages.map((message) => ({ ...message, sessionId: 'sB' })),
    baseExpectation,
  )
  push('显示错误会话内容', r, true)
}
{
  const r = verifySessionTranscript(
    [...messages.slice(0, 3), { ...messages[3]!, id: 'a-wrong' }],
    baseExpectation,
  )
  push('最后一条消息错误（id 不匹配）', r, true)
}
{
  const r = verifySessionTranscript(
    [...messages.slice(0, 3), { ...messages[3]!, text: '第 199 轮回答-END' }],
    baseExpectation,
  )
  push('缺少中间一段文本', r, true)
}
{
  const r = verifyFinalText(expectedText + expectedText, expectedText, 'exact')
  push('重复增量', { ok: r.ok, reasons: r.reason ? [r.reason] : [] }, true)
}
{
  const r = verifyFinalText('END-完整内容-第 199 轮回答', expectedText, 'exact')
  push('文本顺序反转', { ok: r.ok, reasons: r.reason ? [r.reason] : [] }, true)
}
{
  const r = verifyFinalText(expectedText.slice(0, -1), expectedText, 'exact')
  push('最后一个增量没有刷新', { ok: r.ok, reasons: r.reason ? [r.reason] : [] }, true)
}
{
  const r = verifySessionTranscript(
    [
      { id: 'old', role: 'assistant', text: 'SESSION-B-UNIQUE 旧会话内容', sessionId: 'sB' },
      ...messages,
    ],
    baseExpectation,
  )
  push('会话切换混入前一个会话内容', r, true)
}
{
  const r = verifyEventOrder(
    events.filter((event) => event.type !== 'run.change'),
    { sessionId: 'sA', requiredOrder: ['tool:t1:ok', 'change', 'finished:done'] },
  )
  push('文件工具事件缺失', r, true)
}
{
  const r = verifyEventOrder(
    events.filter((event) => event.type !== 'interaction.requested'),
    {
      sessionId: 'sA',
      requiredOrder: ['tool:t1:running', 'approval:ia1', 'tool:t1:ok', 'finished:done'],
    },
  )
  push('审批事件丢失', r, true)
}
{
  const r = verifySessionTranscript(
    [...messages.slice(0, 3), { ...messages[3]!, text: `${expectedText}\n` }],
    baseExpectation,
  )
  push('输出末尾多出换行（exact 策略应判失败）', r, true)
}
{
  const r = verifySessionTranscript(
    [...messages.slice(0, 3), { ...messages[3]!, text: expectedText.slice(0, -1) }],
    baseExpectation,
  )
  push('输出末尾缺少字符', r, true)
}

const markerA = sessionMarker('seed-integrity', 'session-a')
const markerB = sessionMarker('seed-integrity', 'session-b')
const summary = {
  total: cases.length,
  reverseCases: cases.filter((item) => item.expectedDetection).length,
  allPassed: cases.every((item) => item.detected === item.expectedDetection),
  markers: { sessionA: markerA, sessionB: markerB, distinct: markerA !== markerB },
  cases,
}
console.log(JSON.stringify(summary, null, 2))
if (!summary.allPassed) process.exit(1)
