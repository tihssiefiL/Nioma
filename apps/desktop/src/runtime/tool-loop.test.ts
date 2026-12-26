import { expect, it } from 'vitest'
import { ToolLoop } from './tool-loop'

// 两个历史会话的脱敏结构，保留命令形状、批次、结果变化和计划更新。
const search = 'cd /project && grep -rln "Details" --include="*.test.tsx" . ; echo "---css---"; grep -n "exec-drawer" index.css; echo "---width---"; grep -n "WIDTH" atoms/ui.ts | head -3'
const read = 'cd /project && sed -n 14759,14830p index.css'
function batch(i: number, commands: string[], text = 'same', name = 'bash') {
  const content = commands.map((command, j) => ({
    type: 'toolCall' as const, id: i + '-' + j, name, arguments: { command },
  }))
  return {
    message: { content },
    toolResults: content.map(call => ({
      role: 'toolResult' as const, toolCallId: call.id, timestamp: i, toolName: call.name,
      content: [{ type: 'text' as const, text }], isError: false,
    })).reverse(),
  }
}

it('并行探查按发起顺序匹配，第三次提醒、第五次压缩、第八次终止，历史保持原样', () => {
  const loop = new ToolLoop('修改面板。不得通过重复执行非幂等操作进行恢复。')
  for (let i = 1; i <= 8; i++) {
    const turn = batch(i, [search, read])
    if (i % 2) turn.toolResults.reverse()
    loop.observe(turn)
    const sent = JSON.stringify(loop.context(turn.toolResults))
    expect(sent.includes('系统提醒')).toBe(i >= 3 && i < 8)
    expect(sent.includes('已省略')).toBe(i >= 5)
    expect(turn.toolResults[0]?.content).toEqual([{ type: 'text', text: 'same' }])
    expect(loop.stopped).toBe(i === 8)
  }
})

it.each([1, 2, 3, 8])('识别周期 %i，单工具提醒不重置周期', period => {
  const loop = new ToolLoop('')
  for (let i = 0; i < 8 * period; i++) {
    const turn = batch(i, ['cat file' + (i % period)])
    if (i >= 2) turn.toolResults[0]!.content.push({ type: 'text', text: '\n\n[系统提醒] ' + i })
    loop.observe(turn)
    expect(loop.stopped).toBe(i === 8 * period - 1)
  }
})

it('长任务的关联编辑加类型检查、变化的结果、轮询和进度更新不会熔断', () => {
  const loop = new ToolLoop('')
  for (let i = 0; i < 237; i++) {
    if (i < 22) loop.observe(batch(i, ['python3 edit.py\nbunx tsc --noEmit | head -20']))
    else if (i < 100) loop.observe(batch(i, [read], String(i)))
    else if (i < 200) loop.observe(batch(i, ['job'], 'running', 'job_output'))
    else loop.observe(batch(i, ['update'], 'ok', 'task_set_status'))
    expect(loop.stopped).toBe(false)
  }
})
it('用户追加、写入、缺失结果、新 run 都会隔离计数', () => {
  const loop = new ToolLoop('')
  for (let i = 0; i < 7; i++) loop.observe(batch(i, [read]))
  loop.observe(batch(8, ['edit'], 'ok', 'edit'))
  for (let i = 0; i < 7; i++) loop.observe(batch(i, [read]))
  loop.observe({ ...batch(9, [read]), toolResults: [] })
  loop.observe(batch(10, [read]))
  loop.steer('请每隔一分钟轮询一次')
  for (let i = 0; i < 12; i++) loop.observe(batch(i, [read]))
  expect(loop.stopped).toBe(false)
  expect(new ToolLoop('').context(batch(5, [read]).toolResults)).toEqual(batch(5, [read]).toolResults)
})
