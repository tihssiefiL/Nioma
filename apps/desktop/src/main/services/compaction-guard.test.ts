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

describe('compaction summary validation（第九轮回归）', () => {
  it.each([
    ['## 目标\n## 进度\n## 下一步', 'scaffold-only'],
    ['\u200b', 'invisible-only'],
    ['**Goal**\n**Progress**', 'scaffold-only'],
    ['## Goal\n- None', 'placeholder-only'],
  ])('拒绝第九轮复现的无效摘要 %j (%s)', (text, issue) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(false)
    expect(result.issue).toBe(issue)
  })

  it.each([
    '\u200b\u200c\u200d\ufeff',
    '\u2060\u00ad',
    '\u202a\u202c',
    '\ufeff\u200b\u2060\u2063',
  ])('拒绝仅含不可见格式字符的摘要 %j', (text) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(false)
    expect(result.issue).toBe('invisible-only')
  })

  it.each([
    '\u00a0\u3000\u2003',
    '\u2028\u2029',
    '\t \n\r',
  ])('拒绝仅含 Unicode 空白字符的摘要 %j', (text) => {
    expect(validateCompactionSummary(text).valid).toBe(false)
  })

  it.each([
    ['# Goal', 'scaffold-only'],
    ['### Progress', 'scaffold-only'],
    ['## 目标', 'scaffold-only'],
    ['### 进度', 'scaffold-only'],
    ['#### 下一步计划', 'scaffold-only'],
    ['**Goal**', 'scaffold-only'],
    ['**Progress**:', 'scaffold-only'],
    ['__Next Steps__', 'scaffold-only'],
    ['*Key Decisions*', 'scaffold-only'],
    ['_约束与偏好_', 'scaffold-only'],
    ['**关键上下文**', 'scaffold-only'],
    ['### **目标**', 'scaffold-only'],
    ['## Goal\n## Constraints & Preferences\n## Next Steps', 'scaffold-only'],
    ['Goal:\nProgress:', 'scaffold-only'],
  ])('拒绝纯模板标题变体 %j (%s)', (text, issue) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(false)
    expect(result.issue).toBe(issue)
  })

  it.each([
    ['## Goal\n- None', 'placeholder-only'],
    ['## Goal\n- N/A', 'placeholder-only'],
    ['## 目标\n- 暂无', 'placeholder-only'],
    ['## 进度\n- 无', 'placeholder-only'],
    ['## 进度\n- 未填写', 'placeholder-only'],
    ['- None\n- N/A\n- 暂无\n- 无', 'placeholder-only'],
    ['## Goal\n- [ ]\n- [ ]', 'placeholder-only'],
    ['## Next Steps\n1. [Ordered list of what should happen next]', 'placeholder-only'],
    ['**Progress**\n- TBD', 'placeholder-only'],
    ['## 目标\n- none\n## 进度\n- (none)', 'placeholder-only'],
    ['- 《待补充》', 'placeholder-only'],
    ['**Goal**\n- 无', 'placeholder-only'],
  ])('拒绝纯占位符 / 空列表 / 空复选框 %j (%s)', (text, issue) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(false)
    expect(result.issue).toBe(issue)
  })

  it.each([
    '---\n***\n___',
    '- - - -',
    '=====',
    '***\n---\n===',
  ])('拒绝纯分隔符 %j', (text) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(false)
  })

  it.each([
    ['<read-files>\nsrc/a.ts\nsrc/b.ts\n</read-files>', 'file-operations-only'],
    ['<modified-files>\nREADME.md\n</modified-files>', 'file-operations-only'],
    ['<read-files>\nsrc/a.ts\n</read-files>\n<modified-files>\nsrc/b.ts\n</modified-files>', 'file-operations-only'],
    ['src/a.ts\nREADME.md', 'scaffold-only'],
    ['### Done\n- [x]', 'placeholder-only'],
    ['**Turn Context (split turn):**\n\n---', 'scaffold-only'],
    ['<summary>\n</summary>', 'scaffold-only'],
  ])('拒绝纯文件操作 / SDK 包装 / 空结构 %j (%s)', (text, issue) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(false)
    expect(result.issue).toBe(issue)
  })

  it.each([
    '## 目标\n- 无\n## 进度\n- [ ]\n## 下一步\n- None',
    '**Goal**\n- None\n**Progress**\n- N/A',
    '## 目标\n- 暂无\n---\n<read-files>\nsrc/a.ts\n</read-files>',
    '\u200b\n## Goal\n- [ ]',
  ])('拒绝混合无效组合 %j', (text) => {
    expect(validateCompactionSummary(text).valid).toBe(false)
  })

  it.each([
    '使用 Bun',
    '禁止修改配置',
    '已完成 A，继续 B',
    'Keep src/a.ts unchanged',
    '用户取消了原任务',
    '无需继续修改',
    '## 目标\n- 修复登录\n## 进度\n- 已完成 A，继续 B',
    'Goal: ship v2\nProgress: tests green',
    'Goal\n- 修复登录超时',
  ])('保留具备实际语义的简短摘要 %j', (text) => {
    const result = validateCompactionSummary(text)
    expect(result.valid).toBe(true)
    expect(result.semanticCharacters).toBeGreaterThan(0)
  })
})

describe('wrapCompactionStream stopReason 分支（第九轮回归）', () => {
  it.each(['stop', 'length', 'toolUse', 'aborted'] as const)(
    'stopReason=%s 时无效摘要都不会被放行',
    async (stopReason) => {
      const final = message('## 目标\n## 进度', stopReason)
      const original = vi.fn<StreamFn>(async () => streamFrom(final))
      const wrapped = wrapCompactionStream(original)
      const result = await (
        await wrapped(
          { api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never,
          summaryContext,
        )
      ).result()
      expect(result.stopReason).toBe('error')
      expect(isInvalidCompactionSummaryError(result.errorMessage ?? '')).toBe(true)
    },
  )

  it('stopReason=error 的 provider 错误保持原样透传（不误判为摘要无效）', async () => {
    const original = vi.fn<StreamFn>(async () => streamFrom(message('', 'error')))
    const wrapped = wrapCompactionStream(original)
    const result = await (
      await wrapped(
        { api: 'openai-completions', provider: 'eval', id: 'eval-model' } as never,
        summaryContext,
      )
    ).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBe('provider error')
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
