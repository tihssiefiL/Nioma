import { describe, expect, it } from 'vitest'
import {
  classifyRunError,
  deriveTurnError,
  formatRunErrorDiagnostic,
  interruptedWorkText,
  parseLegacyRunFailedText,
  redactDiagnosticText,
  summarizeInterruptedWork,
  withPreservedChangesNotice,
} from './run-error'

describe('classifyRunError（Pi SDK finish_reason 映射）', () => {
  it('正常结束与工具调用不产生运行错误', () => {
    expect(classifyRunError({ errorMessage: '', rawStopReason: 'stop' })).toBeUndefined()
    expect(classifyRunError({ rawStopReason: 'tool_calls' })).toBeUndefined()
    expect(classifyRunError({ rawStopReason: 'function_call' })).toBeUndefined()
    expect(classifyRunError({ errorMessage: 'Provider finish_reason: stop' })).toBeUndefined()
  })

  it('repetition → provider-repetition，保留原始码且可继续', () => {
    const error = classifyRunError({ errorMessage: 'Provider finish_reason: repetition' })
    expect(error?.category).toBe('provider-repetition')
    expect(error?.code).toBe('PROVIDER_REPETITION')
    expect(error?.rawCode).toBe('repetition')
    expect(error?.resumable).toBe(true)
    expect(error?.message).toContain('模型检测到重复生成')
    expect(error?.message).not.toContain('修改已保留')
  })

  it('length → provider-output-limit，可继续且提示工具调用未执行', () => {
    const error = classifyRunError({ errorMessage: 'Provider finish_reason: length' })
    expect(error?.category).toBe('provider-output-limit')
    expect(error?.resumable).toBe(true)
    expect(error?.message).toContain('未完成的工具调用不会执行')
  })

  it('network_error → provider-network-error', () => {
    const error = classifyRunError({ errorMessage: 'Provider finish_reason: network_error' })
    expect(error?.category).toBe('provider-network-error')
    expect(error?.resumable).toBe(true)
  })

  it('content_filter → provider-interrupted（不可继续）', () => {
    const error = classifyRunError({ errorMessage: 'Provider finish_reason: content_filter' })
    expect(error?.category).toBe('provider-interrupted')
    expect(error?.rawCode).toBe('content_filter')
    expect(error?.resumable).toBe(false)
  })

  it('未知 finish_reason 保留原始码，不伪装成可恢复', () => {
    const error = classifyRunError({ errorMessage: 'Provider finish_reason: some_new_reason' })
    expect(error?.category).toBe('provider-interrupted')
    expect(error?.rawCode).toBe('some_new_reason')
    expect(error?.resumable).toBe(false)
    expect(error?.raw).toContain('some_new_reason')
  })

  it('工具参数解析失败 → invalid-tool-arguments，不声称文件已写入', () => {
    const error = classifyRunError({
      errorMessage: 'Invalid arguments for tool "write": Unexpected end of JSON input',
    })
    expect(error?.category).toBe('invalid-tool-arguments')
    expect(error?.resumable).toBe(true)
    expect(error?.incompleteToolCalls?.[0]).toEqual({
      name: 'write',
      reason: 'invalid-arguments',
    })
  })

  it('身份认证失败不可通过继续任务绕过', () => {
    const error = classifyRunError({ errorMessage: '401 Unauthorized: invalid api key' })
    expect(error?.resumable).toBe(false)
    expect(error?.rawCode).toBe('auth')
  })

  it('原始错误超过上限被截断，避免超长错误进入诊断与上下文', () => {
    const error = classifyRunError({
      errorMessage: `Provider finish_reason: repetition\n${'x'.repeat(10_000)}`,
    })
    expect(error?.raw?.length).toBeLessThan(4500)
    expect(error?.raw).toContain('已截断')
  })
})

describe('中断工作概况与保留声明', () => {
  it('没有工具执行/文件改动时不声称已完成修改', () => {
    const error = classifyRunError({ errorMessage: 'Provider finish_reason: repetition' })!
    const text = interruptedWorkText({ status: 'failed', error, changes: [], steps: [] })
    expect(text).toContain('尚未执行工具步骤，也没有文件改动')
    expect(text).not.toContain('改动已保留')
  })

  it('存在文件改动时 repetition 才补充“此前已完成的修改已保留”', () => {
    const base = classifyRunError({ errorMessage: 'Provider finish_reason: repetition' })!
    const withChanges = withPreservedChangesNotice(base, { changedFiles: 2 })
    expect(withChanges.message).toBe('模型检测到重复生成，本次运行已中断。此前已完成的修改已保留。')
    const withoutChanges = withPreservedChangesNotice(base, { changedFiles: 0 })
    expect(withoutChanges.message).toBe('模型检测到重复生成，本次运行已中断。')
  })

  it('汇总已完成步骤/改动/未完成计划/未解决失败/未执行调用/未知副作用', () => {
    const error = {
      ...classifyRunError({ errorMessage: 'Provider finish_reason: repetition' })!,
      incompleteToolCalls: [{ name: 'write', reason: 'truncated-arguments' as const }],
      unknownSideEffects: ['bash'],
    }
    const parts = summarizeInterruptedWork({
      status: 'failed',
      error,
      changes: [{ path: 'src/a.ts' }],
      steps: [
        { name: 'read', status: 'ok' },
        { name: 'edit', status: 'ok' },
        { name: 'bash', status: 'error' },
      ],
      outcome: {
        unresolvedFailures: 1,
        verification: 'not-run',
        verificationConfigured: true,
        taskPlan: { open: 2, total: 4, completed: 2 },
      },
    })
    const text = parts.join('；')
    expect(text).toContain('已修改 1 个文件（改动已保留）')
    expect(text).toContain('已完成 2 个工具步骤')
    expect(text).toContain('1 个工具调用未执行（write')
    expect(text).toContain('不会自动重放')
    expect(text).toContain('1 项未解决的失败')
    expect(text).toContain('任务计划还有 2 步未完成')
    expect(text).toContain('自动验收尚未执行')
  })
})

describe('旧版 RUN_FAILED 文本兼容', () => {
  it('旧版 repetition 文本推导为结构化错误且正文为空', () => {
    const parsed = parseLegacyRunFailedText(
      'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
    )
    expect(parsed?.body).toBe('')
    expect(parsed?.error.category).toBe('provider-repetition')
    expect(parsed?.error.resumable).toBe(true)
  })

  it('旧版普通 RUN_FAILED 保留原始信息但不支持继续', () => {
    const parsed = parseLegacyRunFailedText('RUN_FAILED: 本轮运行失败（网关 502）')
    expect(parsed?.error.code).toBe('RUN_FAILED')
    expect(parsed?.error.resumable).toBe(false)
    expect(parsed?.error.raw).toContain('网关 502')
  })

  it('正常正文不会被误判为旧版错误', () => {
    expect(parseLegacyRunFailedText('任务已完成，RUN_FAILED 只是日志里的字样')).toBeNull()
  })

  it('deriveTurnError 优先结构化 error，其次兼容旧文本', () => {
    const structured = classifyRunError({ errorMessage: 'Provider finish_reason: repetition' })!
    expect(
      deriveTurnError({ status: 'failed', text: '其他文本', error: structured })?.code,
    ).toBe('PROVIDER_REPETITION')
    expect(
      deriveTurnError({ status: 'failed', text: 'RUN_FAILED: 本轮运行失败（超时）' })?.category,
    ).toBe('provider-network-error')
    expect(deriveTurnError({ status: 'done', text: 'RUN_FAILED 不应误判' })).toBeUndefined()
  })
})

describe('诊断信息脱敏', () => {
  it('掩码常见凭据格式', () => {
    const redacted = redactDiagnosticText(
      'Authorization: Bearer abcdefghijklmnop api_key=sk-1234567890abcdef sk-proj-abcdef123456',
    )
    expect(redacted).not.toContain('abcdefghijklmnop')
    expect(redacted).not.toContain('sk-1234567890abcdef')
    expect(redacted).not.toContain('sk-proj-abcdef123456')
  })

  it('诊断文本包含分类/编码/原始码与工作概况，且脱敏', () => {
    const error = classifyRunError({
      errorMessage: 'Provider finish_reason: repetition\nAuthorization: Bearer secret-token-value',
    })!
    const text = formatRunErrorDiagnostic({
      sessionId: 's-1',
      turnId: 't-1',
      status: 'failed',
      modelId: 'm-1',
      error,
      work: { status: 'failed', error, changes: [{ path: 'a.ts' }], steps: [] },
      at: Date.UTC(2026, 0, 1),
    })
    expect(text).toContain('provider-repetition (PROVIDER_REPETITION)')
    expect(text).toContain('原始码: repetition')
    expect(text).toContain('已修改 1 个文件')
    expect(text).not.toContain('secret-token-value')
  })
})
