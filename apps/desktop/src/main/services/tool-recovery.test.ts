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
})
