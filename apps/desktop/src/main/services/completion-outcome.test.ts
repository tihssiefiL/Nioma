import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { summarizeTurnOutcome, type OutcomeStepLike, type OutcomeProbe } from './completion-outcome'

function probeWith(files: Record<string, string>, cwd = process.cwd()): OutcomeProbe {
  const map = new Map(Object.entries(files).map(([key, value]) => [resolve(cwd, key), value]))
  return { readFile: (path) => map.get(resolve(cwd, path)) ?? null }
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


  it('独立复查复现：原文件别处已有 true 时编辑 a:false→true 失败不能判为已恢复', () => {
    const steps: OutcomeStepLike[] = [
      {
        name: 'edit',
        status: 'error',
        input: { path: 'src/config.ts', edits: [{ oldText: 'a: false', newText: 'true' }] },
        output: 'EDIT_TARGET_NOT_FOUND: Could not find the exact text',
      },
      { name: 'read', status: 'ok', input: { path: 'src/config.ts' } },
    ]
    const probe = probeWith({ 'src/config.ts': 'a: false, b: true\n' })
    const outcome = summarizeTurnOutcome(steps, { probe })
    expect(outcome.toolFailureCount).toBe(1)
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toEqual(['edit'])
  })

  it('后续成功编辑同一文件但替换意图不同，仍不解除失败', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'a: false', newText: 'a: true' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'b: false', newText: 'b: true' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('失败编辑之后的成功 write 不能冒充编辑恢复', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'old', newText: 'new' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      { name: 'write', status: 'ok', input: { path: 'a.ts', content: 'new' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('扩大 oldText 上下文后写入同一 newText 视为编辑恢复', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'false', newText: 'true' }] },
        output: 'EDIT_TARGET_AMBIGUOUS: Found 2 occurrences',
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'a: false', newText: 'true' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('批量编辑只有部分意图被后续成功编辑覆盖时仍未解决', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: {
          path: 'a.ts',
          edits: [
            { oldText: 'a: false', newText: 'a: true' },
            { oldText: 'b: false', newText: 'b: true' },
          ],
        },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'a: false', newText: 'a: true' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('批量编辑全部意图被后续成功编辑覆盖时视为已恢复', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: {
          path: 'a.ts',
          edits: [
            { oldText: 'a: false', newText: 'a: true' },
            { oldText: 'b: false', newText: 'b: true' },
          ],
        },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      {
        name: 'edit',
        status: 'ok',
        input: {
          path: 'a.ts',
          edits: [
            { oldText: 'a: false', newText: 'a: true' },
            { oldText: 'b: false', newText: 'b: true' },
          ],
        },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('删除类编辑（newText 为空）同样以 oldText 与空 newText 匹配', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'removeMe\n', newText: '' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'removeMe\n', newText: '' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('已完成的恢复随后被同文件其他编辑覆盖时不再视为达成', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.ts', edits: [{ oldText: 'old', newText: 'new' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'old', newText: 'new' }] },
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.ts', edits: [{ oldText: 'new', newText: 'other' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('write 恢复后被后续不同内容写入覆盖，最终状态未达成', () => {
    const steps: OutcomeStepLike[] = [
      { name: 'write', status: 'error', input: { path: 'a.txt', content: 'A\n' }, output: 'write failed' },
      { name: 'write', status: 'ok', input: { path: 'a.txt', content: 'A\n' } },
      { name: 'write', status: 'ok', input: { path: 'a.txt', content: 'B\n' } },
    ]
    expect(summarizeTurnOutcome(steps).unresolvedFailures).toBe(1)
    const probe = probeWith({ 'a.txt': 'B\n' })
    expect(summarizeTurnOutcome(steps, { probe }).unresolvedFailures).toBe(1)
    const finalA = probeWith({ 'a.txt': 'A\n' })
    expect(summarizeTurnOutcome(steps, { probe: finalA }).unresolvedFailures).toBe(0)
  })

  it('引号内部空白不同不视为同一命令；引号外空白折叠仍视为同一命令', () => {
    const quoteMismatch = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'echo "a  b"' }, output: 'exit code 1' },
      { name: 'bash', status: 'ok', input: { command: 'echo "a b"' } },
    ])
    expect(quoteMismatch.unresolvedFailures).toBe(1)
    const quoteSame = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'echo "a  b"' }, output: 'exit code 1' },
      { name: 'bash', status: 'ok', input: { command: 'echo  "a  b"' } },
    ])
    expect(quoteSame.unresolvedFailures).toBe(0)
    const outsideSpaces = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun   test' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'bun test' } },
    ])
    expect(outsideSpaces.unresolvedFailures).toBe(0)
  })

  it('相同命令但不同环境前缀不视为同一目标', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'FOO=1 bun test' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'FOO=2 bun test' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('bash 与 shell_run 的成功不跨工具类型清除失败', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
      { name: 'shell_run', status: 'ok', input: { command: 'bun test' } },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('同命令同工作目录但后续再次失败时不视为最终恢复', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' },
      { name: 'bash', status: 'ok', input: { command: 'bun test' } },
      { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL again' },
    ])
    // 首次失败没有最终恢复证据，第二次失败本身也未被后续解决：保守都保留。
    expect(outcome.toolFailureCount).toBe(2)
    expect(outcome.unresolvedFailures).toBe(2)
  })

  it('相对路径按任务工作目录归一并比较（cwd 不同则不同目标）', () => {
    const same = summarizeTurnOutcome(
      [
        { name: 'bash', status: 'error', input: { command: 'bun test', cwd: './pkg' }, output: 'FAIL' },
        { name: 'bash', status: 'ok', input: { command: 'bun test', cwd: 'pkg' } },
      ],
      { cwd: '/work/project' },
    )
    expect(same.unresolvedFailures).toBe(0)
    const different = summarizeTurnOutcome(
      [
        { name: 'bash', status: 'error', input: { command: 'bun test', cwd: 'pkg-a' }, output: 'FAIL' },
        { name: 'bash', status: 'ok', input: { command: 'bun test', cwd: 'pkg-b' } },
      ],
      { cwd: '/work/project' },
    )
    expect(different.unresolvedFailures).toBe(1)
    const relativeEdit = summarizeTurnOutcome(
      [
        {
          name: 'edit',
          status: 'error',
          input: { path: 'src/a.ts', edits: [{ oldText: 'x', newText: 'y' }] },
          output: 'EDIT_TARGET_NOT_FOUND',
        },
        {
          name: 'edit',
          status: 'ok',
          input: { path: 'src/a.ts', edits: [{ oldText: 'x', newText: 'y' }] },
        },
      ],
      { cwd: '/work/project' },
    )
    expect(relativeEdit.unresolvedFailures).toBe(0)
  })

  it('后续同路径读取再次失败时先前的成功不构成恢复', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'read', status: 'error', input: { path: 'a.ts' }, output: 'ENOENT' },
      { name: 'read', status: 'ok', input: { path: 'a.ts' } },
      { name: 'read', status: 'error', input: { path: 'a.ts' }, output: 'ENOENT' },
    ])
    expect(outcome.unresolvedFailures).toBe(2)
  })

  it('write 失败且提供授权快照时，快照缺失（如超大/已删除）保守保留未解决', () => {
    const steps: OutcomeStepLike[] = [
      { name: 'write', status: 'error', input: { path: 'a.txt', content: 'A\n' }, output: 'write failed' },
      { name: 'write', status: 'ok', input: { path: 'a.txt', content: 'A\n' } },
    ]
    const emptyProbe: OutcomeProbe = { readFile: () => null }
    expect(summarizeTurnOutcome(steps, { probe: emptyProbe }).unresolvedFailures).toBe(1)
  })
})

describe('召回配置透传（第十五轮）', () => {
  it('透传 verificationConfigured，用于区分未配置验收与配置但未执行', () => {
    const outcome = summarizeTurnOutcome([], { verification: 'not-run', verificationConfigured: true })
    expect(outcome.verificationConfigured).toBe(true)
    const defaulted = summarizeTurnOutcome([])
    expect(defaulted.verificationConfigured).toBeUndefined()
  })
})

describe('重新读取后的编辑恢复证据（第十五轮）', () => {
  it('外部修改导致 oldText 失效 → read 最新内容 → 同目标 newText 编辑成功，视为恢复', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.txt', edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      { name: 'read', status: 'ok', input: { path: 'a.txt' } },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.txt', edits: [{ oldText: 'beta-changed\n', newText: 'beta2\n' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(0)
  })

  it('没有重新读取时，oldText 不同但仍写相同 newText 不算恢复', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.txt', edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.txt', edits: [{ oldText: 'other\n', newText: 'beta2\n' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('重新读取后写入不同 newText 仍不算恢复', () => {
    const outcome = summarizeTurnOutcome([
      {
        name: 'edit',
        status: 'error',
        input: { path: 'a.txt', edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] },
        output: 'EDIT_TARGET_NOT_FOUND',
      },
      { name: 'read', status: 'ok', input: { path: 'a.txt' } },
      {
        name: 'edit',
        status: 'ok',
        input: { path: 'a.txt', edits: [{ oldText: 'other\n', newText: 'unrelated\n' }] },
      },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('单元测试通过但构建失败：不得声称全部验收通过', () => {
    const outcome = summarizeTurnOutcome(
      [
        { name: 'bash', status: 'ok', input: { command: 'bun test' }, output: 'pass 10' },
        { name: 'bash', status: 'error', input: { command: 'bun run build' }, output: 'build failed: TS2322' },
      ],
      { verification: 'failed', verificationConfigured: true, cwd: '/repo' },
    )
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toContain('bash')
    expect(outcome.verification).toBe('failed')
  })

  it('部分子 Agent 成功不能清除其他子 Agent 未完成结果', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'delegate_agent', status: 'error', input: { task: '子任务 A' }, output: '子会话超时未完成' },
      { name: 'delegate_agent', status: 'ok', input: { task: '子任务 B' }, output: '已交付' },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedTools).toContain('delegate_agent')
  })

  it('工具被用户拒绝后没有实际执行，不得声明已经完成操作', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'rm -rf build' }, output: 'APPROVAL_REJECTED: 用户拒绝' },
      { name: 'bash', status: 'ok', input: { command: 'rm -rf build' }, output: 'done' },
    ])
    // 明确拒绝（不可恢复）即使后续有同名成功也不能清除。
    expect(outcome.unresolvedFailures).toBe(1)
    expect(outcome.unresolvedDetails[0]).toContain('APPROVAL_REJECTED')
  })

  it('命令失败后执行无关成功命令，原命令仍未解决', () => {
    const outcome = summarizeTurnOutcome([
      { name: 'bash', status: 'error', input: { command: 'bun run build' }, output: 'exited with code 2' },
      { name: 'bash', status: 'ok', input: { command: 'git status' }, output: 'clean' },
    ])
    expect(outcome.unresolvedFailures).toBe(1)
  })

  it('文件版本冲突后重新读取并成功写入新内容，按最新证据视为已恢复', () => {
    const steps: OutcomeStepLike[] = [
      {
        name: 'write',
        status: 'error',
        input: { path: 'a.txt', content: 'agent-1\n' },
        output: 'FILE_WRITE_CONFLICT: 文件已被其他会话或外部修改',
      },
      { name: 'read', status: 'ok', input: { path: 'a.txt' } },
      { name: 'write', status: 'ok', input: { path: 'a.txt', content: 'user-edit\nagent-2\n' } },
    ]
    expect(summarizeTurnOutcome(steps, { cwd: '/repo' }).unresolvedFailures).toBe(0)
    expect(
      summarizeTurnOutcome(steps, {
        cwd: '/repo',
        probe: probeWith({ '/repo/a.txt': 'user-edit\nagent-2\n' }, '/repo'),
      }).unresolvedFailures,
    ).toBe(0)
    // 没有重新读取就写新内容不能清除冲突失败。
    const noRefresh = summarizeTurnOutcome([
      steps[0]!,
      { name: 'write', status: 'ok', input: { path: 'a.txt', content: 'changed\n' } },
    ], { cwd: '/repo' })
    expect(noRefresh.unresolvedFailures).toBe(1)
  })
})
