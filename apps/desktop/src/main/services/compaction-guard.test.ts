import { describe, expect, it, vi } from 'vitest'
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type AssistantMessage,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
  isInvalidCompactionSummaryError,
  isValidCompactionSummary,
  isSummarizationContext,
  validateCompactionSummary,
  wrapCompactionStream,
} from './compaction-guard'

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
    ...(stopReason === 'error' ? { errorMessage: 'provider error' } : {}),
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
  systemPrompt:
    'You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary.',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Conversation...' }], timestamp: 1 }],
})

const normalContext: TranscriptContext = normalizeContext({
  systemPrompt: 'You are Nioma.',
  messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }], timestamp: 1 }],
})

void streamFrom

describe('compaction summary validation', () => {
  it.each([
    ['', 'empty'],
    ['   \n\t ', 'whitespace'],
    ['\n\n\n', 'whitespace'],
    ['---\n\n***\n___', 'separator-only'],
    ['<read-files>\nsrc/a.txt\nsrc/b.txt\n</read-files>', 'file-operations-only'],
    ['<modified-files>\nsrc/a.txt\n</modified-files>', 'file-operations-only'],
    [
      '## Goal\n## Constraints & Preferences\n- (none)\n## Progress\n### Done\n- [ ]\n### In Progress\n- [ ] [Current work]\n## Key Decisions\n## Next Steps\n1. [Ordered list of what should happen next]\n## Critical Context\n- (none)',
      'placeholder-only',
    ],
    ['**Turn Context (split turn):**\n\n---\n', 'scaffold-only'],
    ['src/a.txt\nsrc/b.txt', 'scaffold-only'],
  ])('拒绝明显无效摘要 %j (%s)', (text, issue) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(false)
    expect(result.issue).toBe(issue)
    expect(isValidCompactionSummary(text)).toBe(false)
  })

  it.each([
    '继续执行当前任务。',
    '## Goal\n- 把 A 文件改成 B 内容\n## Next Steps\n1. 运行 bun test',
    'bun test',
    'OK',
    'src/a.txt 已更新为 B 内容。',
    '已完成：在 src/b.txt 写入 OK，A 保持原样。',
  ])('接受简短或结构化但具备语义的摘要 %j', (text) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(true)
    expect(result.semanticCharacters).toBeGreaterThan(0)
  })

  it('识别摘要系统提示词上下文', () => {
    expect(isSummarizationContext(summaryContext)).toBe(true)
    expect(isSummarizationContext(normalContext)).toBe(false)
  })
})

describe('wrapCompactionStream', () => {
  it('正常摘要透传原事件流并保留 usage', async () => {
    const original = vi.fn<StreamFn>(async () => streamFrom(message('继续任务：保留 Bun 约束。')))
    const wrapped = wrapCompactionStream(original)
    const stream = await wrapped(
      { api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never,
      summaryContext,
    )
    const result = await stream.result()
    expect(result.stopReason).toBe('stop')
    expect(result.content).toEqual([{ type: 'text', text: '继续任务：保留 Bun 约束。' }])
    expect(original).toHaveBeenCalledTimes(1)
  })

  it('摘要为空时返回不可重试的 error stopReason，不提交正常响应', async () => {
    const rejected = vi.fn()
    const original = vi.fn<StreamFn>(async () => streamFrom(message('')))
    const wrapped = wrapCompactionStream(original, { onRejected: rejected })
    const stream = await wrapped(
      { api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never,
      summaryContext,
    )
    const result = await stream.result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toContain('Compaction summary rejected: empty')
    expect(isInvalidCompactionSummaryError(result.errorMessage ?? '')).toBe(true)
    expect(rejected).toHaveBeenCalledWith({ issue: 'empty', errorMessage: 'Compaction summary rejected: empty' })
  })

  it('仅文件操作列表摘要被拒绝', async () => {
    const original = vi.fn<StreamFn>(async () =>
      streamFrom(message('<read-files>\nsrc/a.txt\n</read-files>')),
    )
    const wrapped = wrapCompactionStream(original)
    const result = await (
      await wrapped({ api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never, summaryContext)
    ).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toContain('file-operations-only')
  })

  it('普通对话请求不校验摘要且原样透传', async () => {
    const original = vi.fn<StreamFn>(async () => streamFrom(message('')))
    const wrapped = wrapCompactionStream(original)
    const result = await (
      await wrapped({ api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never, normalContext)
    ).result()
    expect(result.stopReason).toBe('stop')
    expect(original).toHaveBeenCalledTimes(1)
  })

  it('模型错误与取消响应原样透传', async () => {
    const errStream = streamFrom(message('', 'error'))
    const original = vi.fn<StreamFn>(async () => errStream)
    const wrapped = wrapCompactionStream(original)
    const result = await (
      await wrapped({ api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never, summaryContext)
    ).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe('provider error')
  })

  it('连续无效摘要达到上限后短路，不再调用摘要模型', async () => {
    const onCircuitOpen = vi.fn()
    const original = vi.fn<StreamFn>(async () => streamFrom(message('   ')))
    const wrapped = wrapCompactionStream(original, { maxConsecutiveInvalid: 2, onCircuitOpen })
    const model = { api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never
    for (let i = 0; i < 2; i += 1) {
      const result = await (await wrapped(model, summaryContext)).result()
      expect(result.stopReason).toBe('error')
    }
    const third = await (await wrapped(model, summaryContext)).result()
    expect(third.stopReason).toBe('error')
    expect(third.errorMessage).toContain('circuit open')
    expect(original).toHaveBeenCalledTimes(2)
    expect(onCircuitOpen).toHaveBeenCalledTimes(1)
  })

  it('中间出现有效摘要后重置连续无效计数', async () => {
    let call = 0
    const original = vi.fn<StreamFn>(async () => {
      call += 1
      return streamFrom(message(call === 2 ? '有效摘要：继续任务。' : ''))
    })
    const wrapped = wrapCompactionStream(original, { maxConsecutiveInvalid: 2 })
    const model = { api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never
    expect((await (await wrapped(model, summaryContext)).result()).stopReason).toBe('error')
    expect((await (await wrapped(model, summaryContext)).result()).stopReason).toBe('stop')
    expect((await (await wrapped(model, summaryContext)).result()).stopReason).toBe('error')
    // 未触发短路：第三次仍实际调用了原始流
    expect(original).toHaveBeenCalledTimes(3)
  })
})
