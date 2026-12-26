import { describe, expect, it } from 'vitest'
import { summarizeTurnOutcome } from './completion-outcome'

describe('summarizeTurnOutcome', () => {
  it('没有失败时无未解决失败', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'read', status: 'ok', input: { path: 'a.ts' } },
      { name: 'edit', status: 'ok', input: { path: 'a.ts' } },
    ])
    expect(outcome).toMatchObject({ toolFailureCount: 0, unresolvedFailures: 0, verification: 'not-run' })
  })

  it('edit 失败后重新读取并成功编辑视为已恢复', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'edit', status: 'error', input: { path: 'a.ts' }, output: 'Could not find the exact text' },
      { name: 'read', status: 'ok', input: { path: 'a.ts' } },
      { name: 'edit', status: 'ok', input: { path: 'a.ts' } },
    ])
    expect(outcome.toolFailureCount).toBe(1)
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('部分完成：成功写入一个文件，另一个写入失败且未恢复', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'write', status: 'ok', input: { path: 'a.txt' } },
      { name: 'write', status: 'error', input: { path: 'b.txt' }, output: 'EISDIR' },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toEqual(['write'])
    expect(outcome.unresolvedDetails[0]).toContain('b.txt')
  })

  it('同工具成功但不同路径不算解决', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'write', status: 'error', input: { path: 'a.txt' }, output: 'failed' },
      { name: 'write', status: 'ok', input: { path: 'b.txt' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('保留未解决失败并透传验证结果', () => {
    const outcome = summarizeTurnOutcome(
      [
        { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
        { name: 'edit', status: 'ok', input: { path: 'a.ts' } },
      ],
      { verification: 'failed' },
    )
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toEqual(['bash'])
    expect(outcome.verification).toBe('failed')
  })

  it('权限拒绝也作为未解决失败暴露，供如实说明', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'rm -rf /' }, output: 'APPROVAL_REJECTED' },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })
})
