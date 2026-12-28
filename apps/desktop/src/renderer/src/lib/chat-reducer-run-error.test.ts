import { describe, expect, it } from 'vitest'
import type { RunErrorInfo, RuntimeEvent, TurnRecord } from '@nioma/protocol'
import { applyEvent, createSessionChat, replaceWithHistory } from './chat-reducer'

const repetition: RunErrorInfo = {
  category: 'provider-repetition',
  code: 'PROVIDER_REPETITION',
  title: '模型生成中断',
  message: '模型检测到重复生成，本次运行已中断。',
  raw: 'Provider finish_reason: repetition',
  rawCode: 'repetition',
  resumable: true,
}

function finished(overrides: Partial<Extract<RuntimeEvent, { type: 'run.finished' }>> = {}): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.finished',
    runId: 'run-1',
    sessionId: 's-1',
    status: 'failed',
    error: repetition,
    changes: [],
    steps: [],
    outcome: {
      toolFailureCount: 0,
      unresolvedFailures: 0,
      unresolvedTools: [],
      unresolvedDetails: [],
      verification: 'not-run',
    },
    ...overrides,
  }
}

describe('run.finished 结构化错误（第二十一轮）', () => {
  it('错误与助手正文分离：保留有效正文并附带结构化 error', () => {
    let state = applyEvent(createSessionChat(), {
      kind: 'event',
      type: 'run.started',
      runId: 'run-1',
      sessionId: 's-1',
      startedAt: 1,
    } as RuntimeEvent)
    state = applyEvent(
      state,
      finished({ text: '我已经完成前半部分修改', status: 'failed', error: repetition }),
    )
    const assistant = state.messages.find((message) => message.role === 'assistant')
    expect(assistant?.text).toBe('我已经完成前半部分修改')
    expect(assistant?.text).not.toContain('RUN_FAILED')
    expect(assistant?.error).toEqual(repetition)
    expect(assistant?.status).toBe('failed')
  })

  it('首轮直接失败（没有任何流式输出）也生成承载错误提示的助手消息', () => {
    const state = applyEvent(createSessionChat(), finished())
    const assistant = state.messages.find((message) => message.role === 'assistant')
    expect(assistant).toBeTruthy()
    expect(assistant?.text).toBe('')
    expect(assistant?.error).toEqual(repetition)
    expect(assistant?.status).toBe('failed')
  })

  it('历史旧版 RUN_FAILED 文本映射为结构化错误且不显示在助手正文', () => {
    const legacy: TurnRecord = {
      id: 'old-1',
      input: '旧任务',
      text: 'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
      status: 'failed',
      changes: [],
      steps: [],
      startedAt: 1,
      finishedAt: 2,
    }
    const state = replaceWithHistory(createSessionChat(), [legacy])
    const assistant = state.messages.find((message) => message.role === 'assistant')
    expect(assistant?.text).toBe('')
    expect(assistant?.error?.category).toBe('provider-repetition')
    expect(assistant?.error?.resumable).toBe(true)
  })

  it('历史结构化 error 与恢复标记恢复后仍保留', () => {
    const record: TurnRecord = {
      id: 'new-1',
      input: '继续未完成的任务：修复表单',
      text: '部分回答',
      status: 'failed',
      changes: [{ path: 'a.ts', added: 1, removed: 0 }],
      steps: [],
      startedAt: 1,
      finishedAt: 2,
      error: repetition,
      recovery: { fromTurnId: 'old-2', auto: true },
    }
    const state = replaceWithHistory(createSessionChat(), [record])
    const user = state.messages.find((message) => message.role === 'user')
    const assistant = state.messages.find((message) => message.role === 'assistant')
    expect(user?.recovery).toEqual({ fromTurnId: 'old-2', auto: true })
    expect(assistant?.error).toEqual(repetition)
    expect(assistant?.text).toBe('部分回答')
  })

  it('继续任务的 run.started 带 visibleInput 时自动建立用户消息与恢复标记', () => {
    const state = applyEvent(createSessionChat(), {
      kind: 'event',
      type: 'run.started',
      runId: 'run-2',
      sessionId: 's-1',
      startedAt: 10,
      visibleInput: '继续未完成的任务：修复表单',
      recovery: { fromTurnId: 'run-1' },
    } as RuntimeEvent)
    const user = state.messages.find((message) => message.role === 'user')
    expect(user?.text).toBe('继续未完成的任务：修复表单')
    expect(user?.recovery).toEqual({ fromTurnId: 'run-1' })
    expect(state.messages.some((message) => message.role === 'assistant')).toBe(true)
  })
})
