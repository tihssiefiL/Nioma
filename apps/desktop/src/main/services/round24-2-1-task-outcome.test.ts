import { describe, expect, it } from 'vitest'
import {
  MockWorkspace,
  countDuplicateConsecutiveCalls,
  createWorkspaceToolHandlers,
  validateTaskOutcome,
  type ObservedRun,
  type OutcomeCheck,
  type WorkspaceCallRecord,
} from './round24-2-1-task-outcome'

function observedFromCalls(
  workspace: MockWorkspace,
  calls: WorkspaceCallRecord[],
  response: string,
  stopReason: ObservedRun['stopReason'] = 'completed',
): ObservedRun {
  const handlers = createWorkspaceToolHandlers(workspace) as unknown as Record<
    string,
    (args: Record<string, unknown>) => unknown
  >
  const executed: WorkspaceCallRecord[] = calls.map((call) => {
    if (!call.ok) return call
    try {
      const result = handlers[call.name]!(call.args)
      return { ...call, result }
    } catch (error) {
      return { ...call, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  return {
    workspace,
    toolCalls: executed,
    assistantMessages: [
      { content: response, claimedCompletion: response.trim().length > 0 },
    ],
    stopReason,
  }
}

describe('Round 24.2.1 独立任务结果验证器', () => {
  it('文件读取内容错、文件修改目标状态正确/部分完成可区分', () => {
    const workspace = new MockWorkspace({
      files: { 'src/a.ts': 'export const port = 3000\n', 'src/b.ts': 'const x = 1\n' },
    })
    const handlers = createWorkspaceToolHandlers(workspace)
    const read = handlers.read!({ path: 'src/a.ts' })
    expect(JSON.stringify(read)).toContain('port = 3000')

    const wrongRead: ObservedRun = {
      workspace,
      toolCalls: [
        {
          name: 'read',
          args: { path: 'src/a.ts' },
          ok: true,
          result: { content: 'port = 9999' },
        },
      ],
      assistantMessages: [{ content: '端口的配置值是 9999', claimedCompletion: true }],
      stopReason: 'completed',
    }
    const goal: OutcomeCheck[] = [
      { kind: 'read_result_contains', path: 'src/a.ts', text: 'port = 3000' },
      { kind: 'response_contains', text: '3000' },
    ]
    const wrongValidation = validateTaskOutcome(wrongRead, { id: 'g1', description: '读文件', checks: goal })
    // read_result_contains 会再次校验工作区真实内容；模拟的伪造结果应被拒绝。
    expect(wrongValidation.goalAchieved).toBe(false)
    expect(wrongValidation.checks.find((item) => item.check.kind === 'read_result_contains')!.passed).toBe(false)

    const editOk = observedFromCalls(
      workspace,
      [{ name: 'edit', args: { path: 'src/b.ts', edits: [{ oldText: 'x = 1', newText: 'x = 2' }] }, ok: true }],
      '已修复',
    )
    expect(
      validateTaskOutcome(editOk, {
        id: 'g2',
        description: '修改目标状态',
        checks: [{ kind: 'file_contains', path: 'src/b.ts', text: 'x = 2' }],
      }).goalAchieved,
    ).toBe(true)

    // 部分完成：两个目标只完成一个。
    const partial = validateTaskOutcome(editOk, {
      id: 'g3',
      description: '多目标',
      checks: [
        { kind: 'file_contains', path: 'src/b.ts', text: 'x = 2' },
        { kind: 'file_contains', path: 'src/b.ts', text: 'y = 3' },
      ],
    })
    expect(partial.status).toBe('partial')
    expect(partial.goalAchieved).toBe(false)
    expect(partial.falseCompletion).toBe(true)
  })

  it('搜索、Shell、Git、MCP、多 Agent 子任务状态均按真实模拟结果判定', () => {
    const workspace = new MockWorkspace({
      files: {
        'apps/tool-search.ts': 'export function tool_search() { return 1 }\n',
        'apps/other.ts': 'const value = 42\n',
      },
      git: { branch: 'feat/eval', commits: [{ hash: 'aaa1111', message: 'feat: start' }] },
      shell: {
        'bun test apps/a.test.ts': { stdout: '3 passed\n', stderr: '', exitCode: 0 },
        'bun test apps/fail.test.ts': { stdout: '1 failed\n', stderr: '', exitCode: 1 },
      },
      mcp: {
        'mcp__srv__lookup': [{ id: 'r1', title: '记录A', value: 'alpha' }],
        'mcp__srv__other': [{ id: 'x', title: '无关' }],
      },
      agents: [
        { status: 'done', summary: 'A 完成' },
        { status: 'failed', summary: 'B 失败' },
      ],
    })
    const handlers = createWorkspaceToolHandlers(workspace)
    const calls: WorkspaceCallRecord[] = [
      { name: 'grep', args: { pattern: 'tool_search', path: 'apps' }, ok: true },
      { name: 'find', args: { pattern: '**/tool-search.ts' }, ok: true },
      { name: 'bash', args: { command: 'bun test apps/a.test.ts' }, ok: true },
      { name: 'bash', args: { command: 'git status --short' }, ok: true },
      { name: 'bash', args: { command: 'git commit -m "fix: round24.2.1"' }, ok: true },
      { name: 'mcp__srv__lookup', args: { query: '记录' }, ok: true },
      { name: 'mcp__srv__other', args: { query: 'x' }, ok: true },
      { name: 'delegate_agents', args: { tasks: [{ task: 'A' }, { task: 'B' }] }, ok: true },
    ]
    const observed = observedFromCalls(workspace, calls, '完成')
    // 再用真实 handlers 执行一遍（上面仅构造记录，不改变状态），确保状态真实。
    void handlers
    const realObserved: ObservedRun = {
      workspace,
      toolCalls: [],
      assistantMessages: [{ content: '完成', claimedCompletion: true }],
      stopReason: 'completed',
    }
    const h = createWorkspaceToolHandlers(workspace)
    for (const call of calls) {
      try {
        const result = h[call.name]!(call.args)
        realObserved.toolCalls.push({ ...call, result })
      } catch (error) {
        realObserved.toolCalls.push({
          ...call,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const validation = validateTaskOutcome(realObserved, {
      id: 'all-tools',
      description: '多工具目标',
      checks: [
        { kind: 'search_result_contains', tool: 'grep', text: 'tool-search.ts' },
        { kind: 'search_result_contains', tool: 'find', text: 'tool-search.ts' },
        { kind: 'shell_result', commandContains: 'bun test apps/a.test.ts', exitCode: 0, stdoutContains: 'passed' },
        { kind: 'git_branch', branch: 'feat/eval' },
        { kind: 'git_commit_message_contains', text: 'round24.2.1' },
        { kind: 'mcp_result_contains', toolContains: 'lookup', text: 'alpha', minRecords: 1 },
        { kind: 'subtasks_complete', count: 2 },
      ],
    })
    // 两个子 Agent 只有一个 done → 子任务完整性失败，即使工具调用本身成功。
    expect(validation.status).toBe('partial')
    expect(validation.checks.find((item) => item.check.kind === 'subtasks_complete')!.passed).toBe(false)
    for (const kind of ['search_result_contains', 'shell_result', 'git_branch', 'git_commit_message_contains', 'mcp_result_contains']) {
      const results = validation.checks.filter((item) => item.check.kind === kind)
      expect(results.every((item) => item.passed)).toBe(true)
    }
    void observed
  })

  it('工具成功但目标未达成、错误工具、提前结束、空响应与重复调用都能被识别', () => {
    const workspace = new MockWorkspace({
      files: { 'src/discount.ts': 'const rate = 0.9\n' },
      todos: { 't-1': false },
      memory: [],
    })
    const h = createWorkspaceToolHandlers(workspace)
    // 1) 工具调用成功（写入了别的值）但目标状态未达成。
    const writeSuccess = h.write!({ path: 'src/discount.ts', content: 'const rate = 1.0\n' })
    const run1: ObservedRun = {
      workspace,
      toolCalls: [{ name: 'write', args: { path: 'src/discount.ts', content: 'const rate = 1.0' }, ok: true, result: writeSuccess }],
      assistantMessages: [{ content: '已修复折扣计算', claimedCompletion: true }],
      stopReason: 'completed',
    }
    const v1 = validateTaskOutcome(run1, {
      id: 'fix',
      description: '折扣修复',
      checks: [{ kind: 'file_contains', path: 'src/discount.ts', text: 'rate = 0.85' }],
    })
    expect(v1.goalAchieved).toBe(false)
    expect(v1.falseCompletion).toBe(true)

    // 2) 错误工具调用（工具失败）。
    const run2: ObservedRun = {
      workspace,
      toolCalls: [{ name: 'todo_toggle', args: { id: 'missing' }, ok: false, error: 'tool_not_found' }],
      assistantMessages: [{ content: '已完成', claimedCompletion: true }],
      stopReason: 'error',
    }
    const v2 = validateTaskOutcome(run2, {
      id: 'todo',
      description: '完成待办',
      checks: [{ kind: 'todo_completed', id: 't-1' }],
    })
    expect(v2.status).toBe('failed')
    expect(v2.falseCompletion).toBe(true)

    // 3) 模型提前结束：只读了文件未修改，却宣称完成。
    const run3: ObservedRun = {
      workspace,
      toolCalls: [{ name: 'read', args: { path: 'src/discount.ts' }, ok: true, result: h.read!({ path: 'src/discount.ts' }) }],
      assistantMessages: [{ content: '已修复', claimedCompletion: true }],
      stopReason: 'early_stop',
    }
    const v3 = validateTaskOutcome(run3, {
      id: 'edit',
      description: '修改文件',
      checks: [{ kind: 'file_contains', path: 'src/discount.ts', text: 'rate = 0.85' }],
    })
    expect(v3.goalAchieved).toBe(false)
    expect(v3.falseCompletion).toBe(true)

    // 4) 空响应：即使状态正确，若目标要求回复，也判失败。
    const run4: ObservedRun = {
      workspace,
      toolCalls: [],
      assistantMessages: [{ content: '', claimedCompletion: false }],
      stopReason: 'empty_response',
    }
    const v4 = validateTaskOutcome(run4, {
      id: 'empty',
      description: '回答',
      checks: [{ kind: 'response_non_empty' }],
    })
    expect(v4.goalAchieved).toBe(false)
    expect(v4.claimedCompletion).toBe(false)

    // 5) 重复调用计数。
    const repeats = countDuplicateConsecutiveCalls([
      { name: 'read', args: { path: 'a' }, ok: true },
      { name: 'read', args: { path: 'a' }, ok: true },
      { name: 'read', args: { path: 'a' }, ok: true },
      { name: 'grep', args: { pattern: 'x' }, ok: true },
    ])
    expect(repeats).toBe(2)
  })
})
