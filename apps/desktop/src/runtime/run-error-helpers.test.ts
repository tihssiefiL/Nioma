import { describe, expect, it } from 'vitest'
import type { ToolStep } from '@nioma/protocol'
import {
  buildRunErrorInfo,
  collectIncompleteToolCalls,
  finalizeInterruptedSteps,
  toolLoopRunError,
} from './run-error-helpers'

describe('不完整工具调用与结果未知副作用（第二十一轮）', () => {
  it('截断参数（argumentsError）与 repetition 中断消息中的工具调用都被识别为未执行', () => {
    const messages = [
      { role: 'user', content: '任务' },
      {
        role: 'assistant',
        stopReason: 'error',
        content: [
          { type: 'text', text: '部分回答' },
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'write',
            arguments: {},
            argumentsError: 'Unexpected end of JSON input',
          },
          { type: 'toolCall', id: 'call-2', name: 'bash', arguments: { command: 'touch x' } },
        ],
      },
    ]
    const calls = collectIncompleteToolCalls(messages, 0)
    expect(calls).toEqual([
      { name: 'write', reason: 'invalid-arguments' },
      { name: 'bash', reason: 'not-executed' },
    ])
  })

  it('已被 toolResult 配对的调用不算未完成；length 截断标记 truncated-arguments', () => {
    const messages = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'a', name: 'read' }] },
      { role: 'toolResult', toolCallId: 'a', content: [] },
      { role: 'assistant', stopReason: 'length', content: [{ type: 'toolCall', id: 'b', name: 'edit' }] },
    ]
    expect(collectIncompleteToolCalls(messages, 0)).toEqual([
      { name: 'edit', reason: 'truncated-arguments' },
    ])
  })

  it('运行结束时仍 running 的副作用步骤被收敛为错误并标记结果未知，不判成功', () => {
    const steps = new Map<string, ToolStep>([
      ['1', { id: '1', name: 'read', input: {}, status: 'ok' }],
      ['2', { id: '2', name: 'bash', input: { command: 'deploy' }, status: 'running' }],
      ['3', { id: '3', name: 'write', input: { path: 'a' }, status: 'running' }],
      ['4', { id: '4', name: 'grep', input: {}, status: 'running' }],
    ])
    const result = finalizeInterruptedSteps(steps)
    expect(result.unknownSideEffects).toEqual(['bash', 'write'])
    const byId = new Map(result.steps.map((step) => [step.id, step]))
    expect(byId.get('1')?.status).toBe('ok')
    expect(byId.get('2')?.status).toBe('error')
    expect(byId.get('2')?.output).toContain('不会自动重放')
    expect(byId.get('4')?.status).toBe('error')
  })

  it('错误分类保留原始码；未知错误回退到 RUN_FAILED 且不可恢复', () => {
    const repeated = buildRunErrorInfo({ errorMessage: 'Provider finish_reason: repetition' })
    expect(repeated.category).toBe('provider-repetition')
    expect(repeated.resumable).toBe(true)
    const generic = buildRunErrorInfo({ errorMessage: 'boom', thrown: true })
    expect(generic.category).toBe('provider-interrupted')
    expect(generic.code).toBe('PROVIDER_INTERRUPTED')
    expect(generic.raw).toContain('boom')
    expect(generic.resumable).toBe(false)
    expect(toolLoopRunError().code).toBe('TOOL_LOOP')
  })
})
