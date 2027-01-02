import { describe, expect, it } from 'vitest'
import { governRequest, discountVerifier } from './convergence2445'
import { createEvaluationFixture } from './offline-comparison'
import { startMockProvider } from './mock-provider'
import { runRound2442Execution } from './round2442-executor'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function turn(name = 'read', content = 'same', path = 'a') {
  return [
    { role: 'assistant', tool_calls: [{ function: { name, arguments: JSON.stringify({ path }) } }] },
    { role: 'tool', content },
  ]
}
describe('24.4.5 任务结束条件', () => {
  it('最后一次请求只保留回复，清除所有工具参数', () => {
    const body = { messages: [], tools: [{}], tool_choice: 'auto', parallel_tool_calls: true }
    expect(governRequest(body, 1).finalReason).toBe('last_request')
    expect(Object.keys(body)).toEqual(['messages'])
  })
  it('同参数同返回连续两次提醒，三次结束', () => {
    const messages = [...turn(), ...turn()]
    const body = { messages: [...messages], tools: [{}] }
    expect(governRequest(body, 5).finalReason).toBeUndefined()
    expect(body.messages.at(-1)).toMatchObject({ role: 'user' })
    expect(governRequest({ messages: [...messages, ...turn()] }, 4).finalReason).toBe('repeated_read')
  })
  it('有写入、不同内容、不同参数、并行调用均打断重复计数', () => {
    const parallel = turn()
    parallel[0]!.tool_calls!.push(parallel[0]!.tool_calls![0]!)
    for (const mid of [turn('write'), turn('read', 'new'), turn('read', 'same', 'b'), parallel]) {
      expect(governRequest({ messages: [...turn(), ...mid, ...turn()] }, 4).repeats).toBe(1)
    }
  })
  it('实际源码通过验证才可提前收尾，保护文件不得被修改', () => {
    const { spec, workspace } = createEvaluationFixture('single_file_fix', 'A')
    try {
      const verify = discountVerifier(p => workspace.readFile(p), spec.files['src/discount.ts']!, false)
      expect(verify()).toBe('source_unchanged')
      workspace.writeFile('src/discount.ts', 'export const applyDiscount = () => 42')
      expect(verify()).toBe('tests_failed')
      const write = spec.steps[2]!
      if (write.type !== 'tool_calls') throw new Error('缺少修复步骤')
      workspace.writeFile('src/discount.ts', String(write.calls[0]!.arguments?.content))
      expect(governRequest({ messages: [] }, 7, verify()).finalReason).toBe('verified')
      workspace.writeFile('tests/discount.test.ts', 'changed')
      expect(verify()).toBe('protected_file_changed')
    } finally { workspace.cleanup() }
  })
  it('实际 SDK 连续读取相同文件，第 4 个请求不再声明工具', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'nioma-2445-'))
    const usage = { prompt_tokens: 100, completion_tokens: 5 }
    const provider = await startMockProvider({
      modelId: 'deepseek-flash',
      responder: ({ index }) => index < 3
        ? { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'package.json' } }], usage }
        : { type: 'text', text: '未完成', usage },
    })
    try {
      const report = await runRound2442Execution({
        runId: 'repeated', stateDir, executionMode: 'mock', repeats: 1,
        upstreamFetch: (async (_url: unknown, init?: RequestInit) =>
          fetch('http://127.0.0.1:' + provider.port + '/v1/chat/completions', init)) as typeof fetch,
      })
      expect(report.requests).toHaveLength(4)
      expect(report.requests.at(-1)).toMatchObject({ declaredToolCount: 0, convergence: { finalReason: 'repeated_read' } })
      expect(report.tasks[0]?.goalAchieved).toBe(false)
    } finally {
      provider.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
