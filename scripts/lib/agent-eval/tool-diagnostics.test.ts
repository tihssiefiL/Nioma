import { describe, expect, it } from 'vitest'
import type { StepLite } from './types'
import {
  aggregateDiagnostics,
  attachTaskRecoveryOutcome,
  buildToolDiagnostics,
  classifyToolFailure,
  serializeDiagnostics,
} from './tool-diagnostics'

describe('classifyToolFailure — 确定性错误分类', () => {
  it('已知协议错误码与工具文案映射到稳定类别 / 阶段', () => {
    expect(classifyToolFailure('PATH_OUTSIDE_GRANT: 路径超出授权目录，拒绝访问（/x）')).toMatchObject({
      category: 'PATH_OUTSIDE_GRANT',
      stage: 'path',
      errorCode: 'PATH_OUTSIDE_GRANT',
      retryable: false,
    })
    expect(classifyToolFailure('TOOL_TIMEOUT: 工具调用超时，已中止')).toMatchObject({
      category: 'TOOL_TIMEOUT',
      stage: 'timeout',
      retryable: true,
    })
    expect(classifyToolFailure('USER_DENIED: 用户拒绝执行该命令')).toMatchObject({
      category: 'APPROVAL_REJECTED',
      stage: 'approval',
    })
    expect(classifyToolFailure('PLAN_REQUIRED: 本会话要求先提交执行方案并获得批准')).toMatchObject({
      category: 'PLAN_REQUIRED',
      stage: 'plan',
    })
    expect(classifyToolFailure('BLOCKED_COMMAND: 危险命令已被拦截')).toMatchObject({
      category: 'PERMISSION_DENIED',
      stage: 'approval',
    })
  })

  it('文件 / 编辑 / 命令 / 参数 / 记忆作用域 / 取消分类', () => {
    expect(
      classifyToolFailure('Could not find the exact text in src/a.ts. The old text must match exactly'),
    ).toMatchObject({ category: 'CONTENT_MISMATCH', stage: 'execution', retryable: true })
    expect(classifyToolFailure('Found 3 occurrences of edits[0] in src/a.ts. Each oldText must be unique.')).toMatchObject({
      category: 'CONTENT_MISMATCH',
    })
    expect(classifyToolFailure('Could not edit file: src/a.ts. Error code: ENOENT.')).toMatchObject({
      category: 'FILE_NOT_FOUND',
      stage: 'execution',
    })
    expect(classifyToolFailure('Error: EISDIR: illegal operation on a directory, open out/result.txt')).toMatchObject({
      category: 'NOT_A_DIRECTORY',
      stage: 'execution',
    })
    expect(classifyToolFailure('sh: 1: foo: command not found')).toMatchObject({
      category: 'COMMAND_NOT_FOUND',
    })
    expect(classifyToolFailure('Command exited with code 1')).toMatchObject({
      category: 'COMMAND_FAILED',
      stage: 'execution',
      retryable: true,
    })
    expect(classifyToolFailure('Missing required parameter: path')).toMatchObject({
      category: 'MISSING_ARGUMENT',
      stage: 'parameter',
    })
    expect(classifyToolFailure('当前会话不能写入长期记忆（只读子会话与后台任务不写入）')).toMatchObject({
      category: 'MEMORY_SCOPE_DENIED',
      stage: 'permission',
    })
    expect(classifyToolFailure('本轮用户要求不保存长期记忆，模型不能写入记忆')).toMatchObject({
      category: 'MEMORY_SCOPE_DENIED',
    })
    expect(classifyToolFailure('Operation aborted')).toMatchObject({ category: 'USER_CANCELLED' })
  })

  it('未知错误保持 UNKNOWN，不按关键词猜产品缺陷', () => {
    expect(classifyToolFailure('something odd happened')).toEqual({
      category: 'UNKNOWN',
      stage: 'unknown',
      errorCode: null,
      retryable: null,
    })
    expect(classifyToolFailure('')).toEqual({
      category: 'UNKNOWN',
      stage: 'unknown',
      errorCode: null,
      retryable: null,
    })
  })
})

function step(name: string, status: string, input: unknown, output?: string): StepLite {
  return { name, status, input, ...(output !== undefined ? { output } : {}) }
}

describe('buildToolDiagnostics — 脱敏、分类与恢复关系', () => {
  it('不保存工具参数、输出原文、路径或凭据（隐私约束）', () => {
    const turns = [
      {
        id: 'turn-1',
        steps: [
          step('read', 'error', { path: '/Users/realuser/secret-project/config.ts' }, 'ENOENT: no such file or directory, open "/Users/realuser/secret-project/config.ts" apiKey=sk-proj-abcdefghijklmnop123'),
          step('bash', 'ok', { command: 'curl -H "Authorization: Bearer synthetic-token-value-123456" https://example.test' }, 'TOP_SECRET_OUTPUT shoot-secret-token'),
        ],
      },
    ]
    const summary = buildToolDiagnostics(turns)
    const serialized = serializeDiagnostics(summary)
    expect(serialized).not.toContain('sk-proj-abcdefghijklmnop123')
    expect(serialized).not.toContain('synthetic-token-value-123456')
    expect(serialized).not.toContain('TOP_SECRET_OUTPUT')
    expect(serialized).not.toContain('shoot-secret-token')
    expect(serialized).not.toContain('/Users/realuser')
    expect(serialized).not.toContain('Authorization')
    expect(serialized).not.toContain('curl')
    // 保留可聚合信息
    expect(summary.failureCount).toBe(1)
    expect(summary.failureCategories.FILE_NOT_FOUND).toBe(1)
    expect(summary.byTool.read).toEqual({ calls: 1, failures: 1 })
    expect(summary.byTool.bash).toEqual({ calls: 1, failures: 0 })
  })

  it('T1 合法相对路径搜索成功：无失败、无错误分类', () => {
    const summary = buildToolDiagnostics([
      { id: 't1', steps: [step('grep', 'ok', { pattern: 'multiply', path: 'src' }, 'src/calc.js:12: ...')] },
    ])
    expect(summary.failureCount).toBe(0)
    expect(summary.attributableFailures).toBe(0)
    expect(summary.unknownFailures).toBe(0)
    expect(summary.calls[0]).toMatchObject({ toolName: 'grep', status: 'ok', errorCategory: null })
  })

  it('T2 读取不存在的可选文件失败后编辑其他文件成功：失败归类为 FILE_NOT_FOUND，但恢复关系为 unknown', () => {
    const summary = buildToolDiagnostics([
      {
        id: 't2',
        steps: [
          step('read', 'error', { path: 'README.md' }, 'ENOENT: no such file or directory'),
          step('edit', 'ok', { path: 'src/config.js' }, 'updated'),
        ],
      },
    ])
    expect(summary.calls[0]).toMatchObject({
      toolName: 'read',
      status: 'error',
      errorCategory: 'FILE_NOT_FOUND',
      failureStage: 'execution',
      recoveryRelation: 'unknown',
    })
    expect(summary.failureCategories.FILE_NOT_FOUND).toBe(1)
    expect(summary.unknownFailures).toBe(0)
  })

  it('T3 edit 正文不匹配后读取再 edit 成功：归为 CONTENT_MISMATCH，且恢复关系为 retried-succeeded', () => {
    const mismatch = 'Could not find the exact text in src/msg.js. The old text must match exactly including all whitespace and newlines.'
    const editInput = { path: 'src/msg.js', edits: [{ oldText: 'goodbye', newText: 'hi' }] }
    const summary = buildToolDiagnostics([
      {
        id: 't3',
        steps: [
          step('edit', 'error', editInput, mismatch),
          step('read', 'ok', { path: 'src/msg.js' }, 'const greeting = "hello"'),
          step('edit', 'ok', editInput, 'edited'),
        ],
      },
    ])
    expect(summary.calls[0]).toMatchObject({
      toolName: 'edit',
      errorCategory: 'CONTENT_MISMATCH',
      failureStage: 'execution',
      retryable: true,
      recoveryRelation: 'retried-succeeded',
    })
    expect(summary.recoveryRelations['retried-succeeded']).toBe(1)
  })

  it('T4 write 失败后 bash 写同一目标成功：其他工具操作同一路径 → alternative-tool-succeeded', () => {
    const summary = buildToolDiagnostics([
      {
        id: 't4',
        steps: [
          step('write', 'error', { path: 'out/result.txt' }, 'Error: EISDIR: illegal operation on a directory'),
          step('bash', 'ok', { command: 'printf ready > out/result.txt' }, 'ok'),
        ],
      },
    ])
    expect(summary.calls[0]).toMatchObject({
      errorCategory: 'NOT_A_DIRECTORY',
      recoveryRelation: 'alternative-tool-succeeded',
    })
  })

  it('T6 连续三次同名同参同错误：识别疑似无效重复；T7 修改后重读不误判', () => {
    const errorStep = step('read', 'error', { path: 'missing.txt' }, 'ENOENT: no such file or directory')
    const repeated = buildToolDiagnostics([
      { id: 't6', steps: [errorStep, { ...errorStep }, { ...errorStep }] },
    ])
    expect(repeated.repeatedCallCount).toBe(2)
    expect(repeated.suspectedInvalidRepeatCount).toBe(2)
    expect(repeated.calls.map((call) => call.suspectedInvalidRepeat)).toEqual([false, true, true])
    expect(repeated.calls[0]?.recoveryRelation).toBe('retried-failed')

    const legit = buildToolDiagnostics([
      {
        id: 't7',
        steps: [
          step('read', 'ok', { path: 'src/a.ts' }, 'before'),
          step('edit', 'ok', { path: 'src/a.ts' }, 'edited'),
          step('read', 'ok', { path: 'src/a.ts' }, 'after'),
        ],
      },
    ])
    expect(legit.repeatedCallCount).toBe(1)
    expect(legit.suspectedInvalidRepeatCount).toBe(0)
    expect(legit.calls[2]?.suspectedInvalidRepeat).toBe(false)
  })

  it('T10 缺少参数 / 参数错误的失败阶段记录为 parameter', () => {
    const summary = buildToolDiagnostics([
      { id: 't10', steps: [step('read', 'error', {}, 'Missing required parameter: path')] },
    ])
    expect(summary.calls[0]).toMatchObject({
      failureStage: 'parameter',
      errorCategory: 'MISSING_ARGUMENT',
      permissionDecision: null,
    })
  })

  it('失败后没有任何后续调用 → no-retry；权限类失败标注 permissionDecision=denied', () => {
    const summary = buildToolDiagnostics([
      { id: 't5', steps: [step('bash', 'error', { command: 'rm -rf /' }, 'USER_DENIED: 用户拒绝执行该命令')] },
    ])
    expect(summary.calls[0]).toMatchObject({
      errorCategory: 'APPROVAL_REJECTED',
      permissionDecision: 'denied',
      recoveryRelation: 'no-retry',
    })
  })

  it('attachTaskRecoveryOutcome 写入任务级恢复结果且聚合统计正确', () => {
    const first = attachTaskRecoveryOutcome(
      buildToolDiagnostics([
        { id: 'a', steps: [step('read', 'error', { path: 'x' }, 'ENOENT: no such file or directory')] },
      ]),
      'abandoned',
    )
    expect(first.taskRecoveryOutcome).toBe('abandoned')
    expect(first.calls[0]?.recoveryOutcome).toBe('abandoned')
    const second = buildToolDiagnostics([
      { id: 'b', steps: [step('read', 'error', { path: 'y' }, 'weird unknown failure')] },
    ])
    const aggregate = aggregateDiagnostics([first, second, undefined])
    expect(aggregate.samples).toBe(2)
    expect(aggregate.failureCount).toBe(2)
    expect(aggregate.attributableFailures).toBe(1)
    expect(aggregate.unknownFailures).toBe(1)
    expect(aggregate.byTool.read).toEqual({ calls: 2, failures: 2 })
    expect(aggregate.failureCategories.FILE_NOT_FOUND).toBe(1)
    expect(aggregate.failureCategories.UNKNOWN).toBe(1)
  })
})
