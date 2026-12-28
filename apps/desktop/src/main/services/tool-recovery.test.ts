import { describe, expect, it } from 'vitest'
import { describeToolFailureRecovery, recoveryHintText } from './tool-recovery'

describe('describeToolFailureRecovery', () => {
  it.each([
    ['edit', 'Could not find the exact text in src/a.ts', 'recoverable-retry-after-refresh', true],
    ['edit', 'EDIT_TARGET_AMBIGUOUS: Found 2 occurrences', 'recoverable-parameter', true],
    ['edit', 'EDIT_OVERLAPPING_CHANGES: edits[0] and edits[1] overlap in src/a.ts', 'recoverable-parameter', true],
    ['read', 'ENOENT: no such file or directory, open src/x.ts', 'recoverable-parameter', true],
    ['read', 'EISDIR: illegal operation on a directory, read', 'recoverable-alternative', true],
    ['write', 'EISDIR: illegal operation on a directory, open out/result.txt', 'recoverable-parameter', true],
    ['write', 'ENOENT: no such file or directory, open out/a/b.txt', 'recoverable-parameter', true],
    ['bash', 'command not found: foo', 'environment-missing', true],
    ['bash', 'Command timed out after 10 seconds', 'recoverable-alternative', true],
    ['bash', 'Tests 2 failed\nFAIL src/a.test.ts', 'recoverable-retry-after-refresh', true],
    ['bash', 'oops\n\nCommand exited with code 2', 'inspect-result', true],
    ['read', 'EACCES: permission denied, open /etc/x', 'non-recoverable-permission', false],
    ['write', 'PATH_OUTSIDE_GRANT: 路径不在授权范围内', 'non-recoverable-permission', false],
    ['bash', 'APPROVAL_REJECTED: 用户拒绝了该操作', 'non-recoverable-stopped', false],
    ['bash', 'Command aborted by user', 'non-recoverable-stopped', false],
    ['bash', 'Cannot find module "foo"', 'environment-missing', true],
  ] as const)('%s: %j → %s', (tool, text, kind, recoverable) => {
    const result = describeToolFailureRecovery(tool, text)
    expect(result.kind).toBe(kind)
    expect(result.recoverable).toBe(recoverable)
    expect(result.hint.length).toBeGreaterThan(5)
  })

  it('未知错误要求先读输出，不自作主张重试', () => {
    const result = describeToolFailureRecovery('mystery', 'something odd happened')
    expect(result.kind).toBe('inspect-result')
    expect(result.recoverable).toBe(false)
    expect(result.hint).toContain('不要原样重复')
  })

  it('recoveryHintText 带统一前缀', () => {
    expect(recoveryHintText('read', 'ENOENT')).toContain('[恢复建议]')
  })

  it('结构化字段：错误码/可重试/刷新上下文/需授权/副作用不确定/替代工具', () => {
    const invalid = describeToolFailureRecovery(
      'grep',
      'Validation failed: must have required property "pattern"',
    )
    expect(invalid.code).toBe('INVALID_ARGUMENT')
    expect(invalid.retryable).toBe(true)
    expect(invalid.refreshContext).toBe(false)

    const conflict = describeToolFailureRecovery('write', 'FILE_WRITE_CONFLICT: 文件已被其他会话或外部修改')
    expect(conflict.code).toBe('FILE_WRITE_CONFLICT')
    expect(conflict.refreshContext).toBe(true)
    expect(conflict.alternatives).toContain('read')

    const denied = describeToolFailureRecovery('bash', 'PATH_OUTSIDE_GRANT: 路径不在授权范围内')
    expect(denied.requiresAuth).toBe(true)
    expect(denied.retryable).toBe(false)

    const timeout = describeToolFailureRecovery('bash', 'Command timed out after 10 seconds')
    expect(timeout.code).toBe('COMMAND_TIMEOUT')
    expect(timeout.sideEffectUncertain).toBe(true)
    expect(timeout.alternatives).toContain('bash_background')

    const unknownTool = describeToolFailureRecovery('read', 'Tool "reed" not found')
    expect(unknownTool.code).toBe('TOOL_NOT_FOUND')
    expect(unknownTool.kind).toBe('recoverable-alternative')

    const rejected = describeToolFailureRecovery('bash', 'APPROVAL_REJECTED: 用户拒绝了该操作')
    expect(rejected.code).toBe('USER_REJECTED')
    expect(rejected.retryable).toBe(false)

    const editNotFound = describeToolFailureRecovery(
      'edit',
      'EDIT_TARGET_NOT_FOUND。未在当前文件中找到 oldText',
    )
    expect(editNotFound.code).toBe('EDIT_TARGET_NOT_FOUND')
    expect(editNotFound.refreshContext).toBe(true)
    expect(editNotFound.alternatives).toEqual(['read'])
  })

  it('恢复建议文本包含稳定错误码与关键标记且保持单段简洁', () => {
    const text = recoveryHintText('edit', 'EDIT_TARGET_AMBIGUOUS: Found 2 occurrences')
    expect(text).toContain('码=EDIT_TARGET_AMBIGUOUS')
    expect(text).toContain('类=recoverable-parameter')
    expect(text).toContain('可重试=是')
    expect(text).toContain('替代=read')
    expect(text.split('\n\n').length).toBe(2)
    expect(text.length).toBeLessThan(320)
  })
})
