import { describe, expect, it } from 'vitest'
import {
  buildRequestDiagnostic,
  findForbiddenDiagnosticKeys,
} from './diagnostics'

describe('Round 24.3.3 脱敏诊断', () => {
  it('每次请求记录阶段、剩余预算、工具调用摘要与耗时等必需字段', () => {
    const record = buildRequestDiagnostic({
      scenarioId: 'single_file_fix',
      mode: 'D',
      repeatIndex: 0,
      requestIndex: 4,
      attempt: 0,
      phase: 'ready_to_finalize',
      remainingRequestBudget: 5,
      activeToolCount: 14,
      requestedToolNames: ['bash'],
      toolCalls: [
        {
          name: 'bash',
          args: { command: 'bun test', secretPath: '/Users/me/private.txt' },
          ok: true,
          duplicateClass: 'none',
          progressMade: true,
        },
      ],
      discoveryAttempts: 1,
      fallbackReasons: ['discovery_no_result'],
      finalReplyProduced: false,
      finalizationTriggered: false,
      providerFinishReason: 'tool_calls',
      inputTokens: 7000,
      outputTokens: 40,
      cacheReadTokens: 6000,
      cacheWriteTokens: 0,
      requestDurationMs: 512,
      emptyResponse: false,
    })
    expect(record.scenarioId).toBe('single_file_fix')
    expect(record.mode).toBe('D')
    expect(record.requestIndex).toBe(4)
    expect(record.phase).toBe('ready_to_finalize')
    expect(record.remainingRequestBudget).toBe(5)
    expect(record.activeToolCount).toBe(14)
    expect(record.requestedToolNames).toEqual(['bash'])
    expect(record.toolCalls[0]?.tool).toBe('bash')
    expect(record.toolCalls[0]?.argsKeys).toEqual(['command', 'secretPath'])
    expect(record.toolCalls[0]?.argsDigest).toMatch(/^[0-9a-f]{16}$/)
    expect(record.discoveryAttempts).toBe(1)
    expect(record.fallbackReasons).toEqual(['discovery_no_result'])
    expect(record.providerFinishReason).toBe('tool_calls')
    expect(record.inputTokens).toBe(7000)
    expect(record.cacheReadTokens).toBe(6000)
    expect(record.requestDurationMs).toBe(512)
    expect(record.finalReplyProduced).toBe(false)
    expect(record.finalizationTriggered).toBe(false)
    expect(record.progressMade).toBe(true)
    expect(record.duplicateCallClasses).toEqual([])
  })

  it('不记录任何参数值、文件正文、工具输出或密钥', () => {
    const secret = 'sk-super-secret-value-1234567890'
    const record = buildRequestDiagnostic({
      scenarioId: 'simple_qa',
      mode: 'A',
      repeatIndex: 0,
      requestIndex: 0,
      attempt: 0,
      phase: 'executing',
      remainingRequestBudget: 7,
      activeToolCount: 41,
      requestedToolNames: ['read'],
      toolCalls: [
        {
          name: 'read',
          args: { path: 'package.json', content: 'TOP_SECRET_FILE_BODY', apiKey: secret },
          ok: true,
          duplicateClass: 'none',
          progressMade: true,
        },
      ],
      discoveryAttempts: 0,
      fallbackReasons: [],
      finalReplyProduced: false,
      finalizationTriggered: false,
      providerFinishReason: 'tool_calls',
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      requestDurationMs: 100,
      emptyResponse: false,
    })
    const serialized = JSON.stringify(record)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('TOP_SECRET_FILE_BODY')
    expect(serialized).not.toContain('package.json')
    expect(findForbiddenDiagnosticKeys(record)).toEqual([])
  })

  it('重复调用分类汇总去重；无成功调用时 progressMade=false', () => {
    const record = buildRequestDiagnostic({
      scenarioId: 'mcp_tool_task',
      mode: 'D',
      repeatIndex: 0,
      requestIndex: 1,
      attempt: 0,
      phase: 'executing',
      remainingRequestBudget: 1,
      activeToolCount: 17,
      requestedToolNames: ['read', 'read'],
      toolCalls: [
        { name: 'read', args: { path: 'a.ts' }, ok: true, duplicateClass: 'redundant_read', progressMade: false },
        { name: 'read', args: { path: 'b.ts' }, ok: true, duplicateClass: 'redundant_read', progressMade: false },
      ],
      discoveryAttempts: 0,
      fallbackReasons: [],
      finalReplyProduced: false,
      finalizationTriggered: true,
      providerFinishReason: 'tool_calls',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      requestDurationMs: 10,
      emptyResponse: false,
    })
    expect(record.duplicateCallClasses).toEqual(['redundant_read'])
    expect(record.progressMade).toBe(false)
    expect(record.finalizationTriggered).toBe(true)
  })

  it('禁止字段自检可识别嵌套违规键', () => {
    const hits = findForbiddenDiagnosticKeys({ ok: true, nested: { authorization: 'Bearer x', inputTokens: 1 } })
    expect(hits).toEqual(['$.nested.authorization'])
  })
})
