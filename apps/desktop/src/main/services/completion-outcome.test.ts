import { describe, expect, it } from 'vitest'
import { summarizeTurnOutcome, type OutcomeStepLike, type OutcomeProbe } from './completion-outcome'

function probeWith(files: Record<string, string>): OutcomeProbe {
  return { readFile: (path) => (path in files ? files[path]! : null) }
}

describe('summarizeTurnOutcome（操作目标与恢复证据）', () => {
  it('没有失败时无未解决失败', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'read', status: 'ok', input: { path: 'a.ts' } },
      { name: 'edit', status: 'ok', input: { path: 'a.ts' } },
    ])
    expect(outcome).toMatchObject({ toolFailureCount: 0, unresolvedFailures: 0, verification: 'not-run' })
  })

  it('edit 匹配失败后重新读取并以同一目标文本编辑成功视为已恢复', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'beta', newText: 'beta2' }] },
        output: 'EDIT_TARGET_NOT_FOUND: Could not find the exact text',
      },
      { name: 'read', status: 'ok', input: { path: 'a.ts' } },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'beta-changed', newText: 'beta2' }] },
      },
    ])
    expect(outcome.toolFailureCount).toBe(1)
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('部分完成：成功写入一个文件，另一个写入失败且未恢复', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'write', status: 'ok', input: { path: 'a.txt', content: 'ok' } },
      { name: 'write', status: 'error', input: { path: 'b.txt', content: 'x' }, output: 'EISDIR' },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toEqual(['write'])
    expect(outcome.unresolvedDetails[0]).toContain('b.txt')
  })

  it('同工具成功但不同路径不算解决', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'write', status: 'error', input: { path: 'a.txt', content: 'x' }, output: 'failed' },
      { name: 'write', status: 'ok', input: { path: 'b.txt', content: 'x' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('保留未解决失败并透传验证结果', () => {
    const outcome = summarizeTurnOutcome(
      [
        { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
        { name: 'edit', status: 'ok', input: { path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] } },
      ],
      { verification: 'failed' },
    )
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toEqual(['bash'])
    expect(outcome.verification).toBe('failed')
  })

  it('权限拒绝也作为未解决失败暴露，且后续同名成功也不能清除', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'rm -rf /' }, output: 'APPROVAL_REJECTED' },
      { name: 'bash', status: 'ok', input: { command: 'rm -rf /' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('bun test 失败 → pwd 成功，仍未解决', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL src/a.test.ts' },
      { name: 'bash', status: 'ok', input: { command: 'pwd' } },
    ])
    expect(outcome).toMatchObject({ toolFailureCount: 1, unresolvedFailures: 1 })
    expect(outcome.unresolvedTools).toEqual(['bash'])
  })

  it('bun test 失败 → ls 成功，仍未解决', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'ls' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('bun test 失败 → 修复代码 → bun test 成功，已解决', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
      { name: 'edit', status: 'ok', input: { path: 'src/a.ts', edits: [{ oldText: '1', newText: '2' }] } },
      { name: 'bash', status: 'ok', input: { command: 'bun test' }, output: 'pass' },
    ])
    expect(outcome.toolFailureCount).toBe(1)
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('bun test 失败 → bun run typecheck 成功，不能直接判定测试已解决', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'bun run typecheck' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('不同工作目录同名测试命令不算恢复', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test', cwd: 'apps/a' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'bun test', cwd: 'apps/b' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('复合/动态 Shell 命令不做空白归一化（避免错误合并）', () => {
    const resolved = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test && echo ok' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'bun test && echo ok' } },
    ])
    expect(resolved.unresolvedFailures).toBe(0)
    const notResolved = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test && echo ok' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'bun  test && echo ok' } },
    ])
    expect(notResolved.unresolvedFailures).toBe(1)
  })

  it('edit A 文件失败 → edit B 文件成功，仍未解决', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'x', newText: 'y' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      { name: 'edit', status: 'ok', input: { path: 'b.ts', edits: [{ oldText: 'x', newText: 'y' }] } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('edit A 文件失败 → read A 文件成功，仍未解决', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'x', newText: 'y' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      { name: 'read', status: 'ok', input: { path: 'a.ts' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('edit A 文件失败 → 同一文件无关修改成功，不能无条件抹除失败', () => {
    const outcome = summarizeTurnOutcome(
      [
        {
          name: 'edit',
          status: 'error',
          input: { path: 'a.ts', edits: [{ oldText: 'x', newText: 'target-change' }] },
          output: 'EDIT_TARGET_NOT_FOUND',
        },
        {
          name: 'edit',
          status: 'ok',
          input: { path: 'a.ts', edits: [{ oldText: 'other', newText: 'unrelated-change' }] },
        },
      ],
      { probe: probeWith({ 'a.ts': 'other->unrelated-change\nx\n' }) },
    )
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('edit A 文件失败 → 修正匹配后成功（同一目标文本），已解决', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'x', newText: 'target-change' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'real-x', newText: 'target-change' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('write 失败 → 其他合法方式完成同一目标（磁盘内容等于期望），已解决', () => {
    const outcome = summarizeTurnOutcome(
      [
        { name: 'write', status: 'error', input: { path: 'out.txt', content: 'done\n' }, output: 'EIO: i/o error' },
        { name: 'bash', status: 'ok', input: { command: "printf 'done\\n' > out.txt" } },
      ],
      { probe: probeWith({ 'out.txt': 'done\n' }) },
    )
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('write 失败且磁盘内容不一致，仍未解决', () => {
    const outcome = summarizeTurnOutcome(
      [
        { name: 'write', status: 'error', input: { path: 'out.txt', content: 'done\n' }, output: 'EIO: i/o error' },
        { name: 'bash', status: 'ok', input: { command: 'touch out.txt' } },
      ],
      { probe: probeWith({ 'out.txt': '' }) },
    )
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('同一任务多条失败，仅部分恢复', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
      { name: 'bash', status: 'error', input: { command: 'bun run build' }, output: 'ERROR' },
      { name: 'bash', status: 'ok', input: { command: 'bun test' } },
    ])
    expect(outcome.toolFailureCount).toBe(2)
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedDetails[0]).toContain('bun run build')
  })

  it('压缩之后（大量无关成功步骤跟进）仍保留未解决错误', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
      ...Array.from({ length: 10 }, (_, i) => ({
        name: 'read',
        status: 'ok',
        input: { path: `src/f${i}.ts` },
      })) as OutcomeStepLike[],
    ])
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toEqual(['bash'])
  })
})
