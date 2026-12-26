import { describe, expect, it, vi } from 'vitest'
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type AssistantMessage,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { CompactionGovernor, compactionModelKey } from './compaction-governor'
import { CIRCUIT_OPEN_ERROR_MESSAGE, isSummarizationContext } from './compaction-guard'

function message(text: string, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider: 'eval',
    model: 'eval-model',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  }
}

function streamFrom(final: AssistantMessage) {
  const stream = createAssistantMessageEventStream()
  if (final.stopReason === 'error' || final.stopReason === 'aborted') {
    stream.push({ type: 'error', reason: final.stopReason, error: final })
  } else {
    stream.push({ type: 'start', partial: final })
    stream.push({ type: 'done', reason: 'stop', message: final })
  }
  return stream
}

const summaryContext: TranscriptContext = normalizeContext({
  systemPrompt: 'You are a context summarization assistant. Produce a summary.',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Conversation...' }], timestamp: 1 }],
})

const normalContext: TranscriptContext = normalizeContext({
  systemPrompt: 'You are Nioma.',
  messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }], timestamp: 1 }],
})

const modelA = { api: 'openai-completions', provider: 'eval', id: 'model-a', baseUrl: 'http://a/v1' } as never
const modelB = { api: 'openai-completions', provider: 'eval', id: 'model-b', baseUrl: 'http://b/v1' } as never

describe('CompactionGovernor', () => {
  it('同一逻辑会话连续两次无效摘要后第三次短路，不再调用摘要模型', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    const original = vi.fn<StreamFn>(async () => streamFrom(message('## 目标\n## 进度')))
    const onCircuitOpen = vi.fn()
    governor.setEvents({ onCircuitOpen })
    const wrapped = governor.wrap('session-1', original, 'auto')

    expect((await (await wrapped(modelA, summaryContext)).result()).stopReason).toBe('error')
    expect((await (await wrapped(modelA, summaryContext)).result()).stopReason).toBe('error')
    const third = await (await wrapped(modelA, summaryContext)).result()
    expect(third.stopReason).toBe('error')
    expect(third.errorMessage).toBe(CIRCUIT_OPEN_ERROR_MESSAGE)
    expect(original).toHaveBeenCalledTimes(2)
    expect(onCircuitOpen).toHaveBeenCalledTimes(1)
    expect(governor.snapshot('session-1')).toMatchObject({ consecutiveInvalid: 2, circuitOpen: true })
  })

  it('不同逻辑会话严格隔离：会话 A 熔断不影响会话 B', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    const failing = vi.fn<StreamFn>(async () => streamFrom(message('')))
    const healthy = vi.fn<StreamFn>(async () => streamFrom(message('继续任务：保留 Bun 约束。')))
    const a = governor.wrap('session-a', failing, 'auto')
    const b = governor.wrap('session-b', healthy, 'auto')
    await (await a(modelA, summaryContext)).result()
    await (await a(modelA, summaryContext)).result()
    const thirdA = await (await a(modelA, summaryContext)).result()
    expect(thirdA.errorMessage).toBe(CIRCUIT_OPEN_ERROR_MESSAGE)
    const ok = await (await b(modelA, summaryContext)).result()
    expect(ok.stopReason).toBe('stop')
    expect(healthy).toHaveBeenCalledTimes(1)
    expect(governor.snapshot('session-b')?.consecutiveInvalid).toBe(0)
  })

  it('手动重试显式恢复：清零熔断后允许再次请求，成功后继续正常', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let response: 'invalid' | 'valid' = 'invalid'
    const original = vi.fn<StreamFn>(async () =>
      streamFrom(message(response === 'valid' ? '使用 Bun，保留 src/a.ts 不变。' : '### Done\n- [ ]')),
    )
    const auto = governor.wrap('s', original, 'auto')
    await (await auto(modelA, summaryContext)).result()
    await (await auto(modelA, summaryContext)).result()
    expect((await (await auto(modelA, summaryContext)).result()).errorMessage).toBe(
      CIRCUIT_OPEN_ERROR_MESSAGE,
    )
    expect(original).toHaveBeenCalledTimes(2)

    // 用户手动重试：即使仍返回无效摘要也会真实发起一次请求，状态从 1 重新计数（不会永久锁死）
    const manual = governor.wrap('s', original, 'manual')
    const manualResult = await (await manual(modelA, summaryContext)).result()
    expect(manualResult.stopReason).toBe('error')
    expect(original).toHaveBeenCalledTimes(3)
    expect(governor.snapshot('s')?.circuitOpen).toBe(false)

    response = 'valid'
    const recovered = await (await governor.wrap('s', original, 'auto')(modelA, summaryContext)).result()
    expect(recovered.stopReason).toBe('stop')
    expect(governor.snapshot('s')?.consecutiveInvalid).toBe(0)
    expect(governor.snapshot('s')?.circuitOpen).toBe(false)
  })

  it('模型或渠道切换后自动清除失败状态', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    const original = vi.fn<StreamFn>(async () => streamFrom(message('   ')))
    const auto = governor.wrap('s', original, 'auto')
    await (await auto(modelA, summaryContext)).result()
    await (await auto(modelA, summaryContext)).result()
    expect((await (await auto(modelA, summaryContext)).result()).errorMessage).toBe(
      CIRCUIT_OPEN_ERROR_MESSAGE,
    )
    // 切换模型后（首次摘要仍无效）计数从 1 开始，不沿用旧熔断
    const switched = await (await auto(modelB, summaryContext)).result()
    expect(switched.stopReason).toBe('error')
    expect(switched.errorMessage).not.toBe(CIRCUIT_OPEN_ERROR_MESSAGE)
    expect(original).toHaveBeenCalledTimes(3)
    expect(governor.snapshot('s')?.circuitOpen).toBe(false)
  })

  it('有效摘要成功后重置失败计数与熔断', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let call = 0
    const original = vi.fn<StreamFn>(async () => {
      call += 1
      return streamFrom(message(call === 1 ? '' : '继续原任务：已完成 A，继续 B'))
    })
    const auto = governor.wrap('s', original, 'auto')
    await (await auto(modelA, summaryContext)).result()
    expect(governor.snapshot('s')?.consecutiveInvalid).toBe(1)
    await (await auto(modelA, summaryContext)).result()
    expect(governor.snapshot('s')?.consecutiveInvalid).toBe(0)
  })

  it('普通对话请求不进入熔断检查且原样透传', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 1 })
    const original = vi.fn<StreamFn>(async (_model, context) =>
      streamFrom(message(isSummarizationContext(context) ? '' : '你好')),
    )
    const auto = governor.wrap('s', original, 'auto')
    await (await auto(modelA, summaryContext)).result()
    expect(governor.snapshot('s')?.circuitOpen).toBe(true)
    // 熔断开启后普通对话请求仍必须正常放行（不经过摘要保护分支）
    const normal = await (await auto(modelA, normalContext)).result()
    expect(normal.stopReason).toBe('stop')
    expect(original).toHaveBeenCalledTimes(2)
    expect(governor.snapshot('s')?.circuitOpen).toBe(true)
  })

  it('provider 错误（stopReason=error）不计入无效摘要也不重置计数', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    const original = vi.fn<StreamFn>(async () => streamFrom(message('', 'error')))
    const auto = governor.wrap('s', original, 'auto')
    const result = await (await auto(modelA, summaryContext)).result()
    expect(result.stopReason).toBe('error')
    expect(governor.snapshot('s')).toMatchObject({ consecutiveInvalid: 0, circuitOpen: false })
  })

  it('进程重启（新 governor 实例）后不保留熔断状态', async () => {
    const first = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    const failing = vi.fn<StreamFn>(async () => streamFrom(message('')))
    const w1 = first.wrap('s', failing, 'auto')
    await (await w1(modelA, summaryContext)).result()
    await (await w1(modelA, summaryContext)).result()
    expect(first.snapshot('s')?.circuitOpen).toBe(true)

    const restarted = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    expect(restarted.snapshot('s')).toBeNull()
    const healthy = vi.fn<StreamFn>(async () => streamFrom(message('继续任务：使用 Bun')))
    const w2 = restarted.wrap('s', healthy, 'auto')
    expect((await (await w2(modelA, summaryContext)).result()).stopReason).toBe('stop')
    expect(healthy).toHaveBeenCalledTimes(1)
  })

  it('状态表有界：超过 maxSessions 按最近更新时间淘汰最旧会话', async () => {
    let tick = 0
    const governor = new CompactionGovernor({ maxSessions: 2, now: () => ++tick })
    const failing = vi.fn<StreamFn>(async () => streamFrom(message('')))
    for (const key of ['a', 'b', 'c']) {
      const wrapped = governor.wrap(key, failing, 'auto')
      await (await wrapped(modelA, summaryContext)).result()
    }
    expect(governor.size()).toBe(2)
    expect(governor.snapshot('a')).toBeNull()
    expect(governor.snapshot('c')).not.toBeNull()
    // 被淘汰会话重新进入时是干净状态，不被旧失败阻断
    const fresh = vi.fn<StreamFn>(async () => streamFrom(message('有效摘要：继续')))
    expect((await (await governor.wrap('a', fresh, 'auto')(modelA, summaryContext)).result()).stopReason).toBe('stop')
  })

  it('同一会话并发摘要请求被串行化，计数不竞态', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let active = 0
    let maxActive = 0
    const original = vi.fn<StreamFn>(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      return streamFrom(message(''))
    })
    const wrapped = governor.wrap('s', original, 'auto')
    const runOne = async () => (await wrapped(modelA, summaryContext)).result()
    const results = await Promise.all([runOne(), runOne(), runOne()])
    expect(maxActive).toBe(1)
    expect(original).toHaveBeenCalledTimes(2)
    expect(results.every((result) => result.stopReason === 'error')).toBe(true)
    // 第 1、2 次真正调用，第 3 次排队执行时看到熔断已开，短路不再调用模型
    expect(governor.snapshot('s')?.consecutiveInvalid).toBe(2)
    expect(governor.snapshot('s')?.circuitOpen).toBe(true)
  })

  it('forget 释放会话状态', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 1 })
    const failing = vi.fn<StreamFn>(async () => streamFrom(message('')))
    const wrapped = governor.wrap('s', failing, 'auto')
    await (await wrapped(modelA, summaryContext)).result()
    expect(governor.snapshot('s')?.circuitOpen).toBe(true)
    governor.forget('s')
    expect(governor.snapshot('s')).toBeNull()
    expect(governor.size()).toBe(0)
  })

  it('compactionModelKey 区分 provider / model / baseUrl', () => {
    expect(compactionModelKey(modelA)).not.toBe(compactionModelKey(modelB))
  })
})
