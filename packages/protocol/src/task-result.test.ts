import { describe, expect, it } from 'vitest'
import { resolveTaskResult, taskResultLabel } from './task-result'
import type { TurnOutcomeSummary } from './runtime'

const clean: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}

describe('resolveTaskResult（统一任务结果判定）', () => {
  it('纯问答：有有效输出、无工具失败、未配置验收视为完成但未验证', () => {
    const result = resolveTaskResult({ status: 'done', outcome: clean, text: '这是解释。' })
    expect(result).toMatchObject({ kind: 'completed', succeeded: true, verified: false })
    expect(result.lifecycle).toBe('done')
  })

  it('只读分析：读取步骤成功但模型有结论输出 → 完成', () => {
    const result = resolveTaskResult({ status: 'done', outcome: clean, text: '结论：只读，无改动' })
    expect(result.kind).toBe('completed')
    expect(result.succeeded).toBe(true)
  })

  it('工具失败未恢复：模型声称完成也不能成功', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: {
        ...clean,
        toolFailureCount: 1,
        unresolvedFailures: 1,
        unresolvedTools: ['edit'],
        unresolvedDetails: ['edit(a.ts): EDIT_TARGET_NOT_FOUND'],
      },
      text: '已经全部修改完成',
    })
    expect(result.kind).toBe('unresolved-failures')
    expect(result.succeeded).toBe(false)
    expect(result.reason).toContain('未解决')
  })

  it('存在实际改动但仍有未解决失败 → 部分完成', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: {
        ...clean,
        toolFailureCount: 1,
        unresolvedFailures: 1,
        unresolvedTools: ['write'],
        unresolvedDetails: ['write(b.ts): EISDIR'],
      },
      text: '完成了 a',
      changes: [{ path: 'a.ts', added: 2, removed: 1 }],
    })
    expect(result.kind).toBe('partial')
    expect(result.succeeded).toBe(false)
  })

  it('工具失败后成功恢复 → 允许成功', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...clean, toolFailureCount: 1, unresolvedFailures: 0 },
      text: '修复后测试通过',
    })
    expect(result.kind).toBe('completed')
    expect(result.succeeded).toBe(true)
  })

  it('自动验收失败不能记为通过', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...clean, verification: 'failed' },
      text: '测试通过',
    })
    expect(result.kind).toBe('verification-failed')
    expect(result.succeeded).toBe(false)
    expect(result.verified).toBe(false)
  })

  it('配置了验收命令但未执行 → verification-not-run 不算完成', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...clean, verificationConfigured: true },
      text: '完成',
    })
    expect(result.kind).toBe('verification-not-run')
    expect(result.succeeded).toBe(false)
  })

  it('未配置验收命令时 not-run 不视为失败但也不标已验证', () => {
    const result = resolveTaskResult({ status: 'done', outcome: clean, text: '完成' })
    expect(result.succeeded).toBe(true)
    expect(result.verified).toBe(false)
  })

  it('验收通过才 verified=true', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...clean, verification: 'passed' },
      text: '完成',
    })
    expect(result).toMatchObject({ kind: 'completed', succeeded: true, verified: true })
  })

  it('验收失败导致生命周期 failed 时仍归类验收失败，不误报异常中断', () => {
    const result = resolveTaskResult({
      status: 'failed',
      outcome: { ...clean, verification: 'failed' },
      text: '测试全部通过',
      failureReason: '自动验收失败',
    })
    expect(result.kind).toBe('verification-failed')
    expect(result.succeeded).toBe(false)
  })

  it('用户取消不算完成', () => {
    const result = resolveTaskResult({ status: 'stopped', outcome: clean, text: '部分输出' })
    expect(result.kind).toBe('cancelled')
    expect(result.succeeded).toBe(false)
    expect(result.lifecycle).toBe('stopped')
  })

  it('异常退出/失败算 interrupted，保留原因', () => {
    const result = resolveTaskResult({ status: 'failed', failureReason: '运行时异常退出' })
    expect(result.kind).toBe('interrupted')
    expect(result.succeeded).toBe(false)
    expect(result.reason).toContain('异常')
  })

  it('无有效输出不能算成功', () => {
    const result = resolveTaskResult({ status: 'done', outcome: clean, text: '   ' })
    expect(result.kind).toBe('unconfirmed')
    expect(result.succeeded).toBe(false)
  })

  it('声明的交付物缺失实际改动 → 部分完成', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: clean,
      text: '两个文件都改好了',
      deliverables: [
        { path: 'a.ts', note: 'a' },
        { path: 'b.ts', note: 'b' },
      ],
      changes: [{ path: '/work/a.ts', added: 1, removed: 0 }],
    })
    expect(result.kind).toBe('partial')
    expect(result.succeeded).toBe(false)
    expect(result.unmatchedDeliverables).toBe(1)
    expect(result.reason).toContain('b.ts')
  })

  it('验收被取消 → cancelled，不视为完成', () => {
    const result = resolveTaskResult({
      status: 'done',
      outcome: { ...clean, verification: 'cancelled' },
      text: '完成',
    })
    expect(result.kind).toBe('cancelled')
    expect(result.succeeded).toBe(false)
  })

  it('运行尚未结束不判定成功', () => {
    const result = resolveTaskResult({ status: 'running', outcome: clean, text: '部分输出' })
    expect(result.kind).toBe('unconfirmed')
    expect(result.succeeded).toBe(false)
  })

  it('提供可读中文标签', () => {
    expect(taskResultLabel('completed')).toBe('已完成')
    expect(taskResultLabel('verification-not-run')).toBe('验收未执行')
  })
})
