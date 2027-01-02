// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { DelegationBatchSummary } from '@nioma/protocol'
import { TurnDelegationSummary, describeDelegationSummary } from './TurnDelegationSummary'

const base: DelegationBatchSummary = {
  batchId: 'parent-run',
  parentSessionId: 'parent',
  parentRunId: 'parent-run',
  children: [
    {
      childSessionId: 'c1',
      childRunId: 'r1',
      title: '分析',
      role: 'explore',
      status: 'done',
      deliveryStatus: 'verified',
      durationMs: 1200,
      startedAt: 100,
      finishedAt: 1300,
      usage: { available: true, totalTokens: 500, cost: 0.01, currency: 'CNY' },
    },
    {
      childSessionId: 'c2',
      childRunId: 'r2',
      title: '实现',
      role: 'implement',
      status: 'done',
      deliveryStatus: 'unverified',
      durationMs: 900,
      startedAt: 200,
      finishedAt: 1100,
      usage: { available: false, incomplete: true },
    },
  ],
  counts: {
    total: 2,
    done: 2,
    failed: 0,
    cancelled: 0,
    timeout: 0,
    verified: 1,
    unverified: 1,
    conflictOrPartial: 0,
    blocked: 0,
    queued: 0,
  },
  parallelWallClockMs: 1200,
  parentUsage: { available: true, totalTokens: 800, cost: 0.03, currency: 'CNY' },
  childUsage: { available: true, incomplete: true, totalTokens: 500, cost: 0.01, currency: 'CNY' },
  totalUsage: { available: true, incomplete: true, totalTokens: 1300, cost: 0.04, currency: 'CNY' },
  complete: false,
  generatedAt: 1,
}

describe('TurnDelegationSummary', () => {
  it('展示子任务数量、完成情况、并行耗时与父子消耗，并标注未验证/不完整', () => {
    const display = describeDelegationSummary(base)
    expect(display.label).toContain('2 个子任务')
    expect(display.label).toContain('2/2 完成')
    expect(display.label).toContain('1 未验证')
    expect(display.label).toContain('并行 1.2s')
    expect(display.label).toContain('子任务 500 tokens')
    expect(display.label).toContain('父任务合计 1.3k tokens')
    expect(display.label).toContain('统计不完整')
    expect(display.tone).toBe('warning')
    expect(display.detail).toContain('usage 不可用')
  })

  it('失败或冲突时使用 danger 语气', () => {
    const display = describeDelegationSummary({
      ...base,
      counts: { ...base.counts, failed: 1, conflictOrPartial: 1 },
    })
    expect(display.tone).toBe('danger')
    expect(display.label).toContain('失败')
  })

  it('展示排队/阻塞/依赖/队列原因，并兼容缺少新字段的历史汇总', () => {
    const summary = {
      ...base,
      decision: 'sequential' as const,
      decisionReasons: ['存在已知文件写入冲突提示'],
      counts: { ...base.counts, blocked: 1, queued: 1 },
      children: [
        { ...base.children[0]!, taskId: 'A', dependsOn: ['T0'], queueReason: 'waiting-dependency', queueWaitMs: 1200, blockedReason: undefined },
        { ...base.children[1]!, taskId: 'B', queueReason: 'file-write-conflict', status: 'failed' as const, blockedReason: '前置任务 A 未成功' },
      ],
    }
    const display = describeDelegationSummary(summary)
    expect(display.label).toContain('1 阻塞')
    expect(display.label).toContain('1 排队')
    expect(display.label).toContain('策略 sequential')
    expect(display.detail).toContain('依赖 T0')
    expect(display.detail).toContain('等待前置任务')
    expect(display.detail).toContain('文件写入冲突')
    expect(display.detail).toContain('前置任务 A 未成功')
    expect(display.tone).toBe('danger')
    // 历史会话没有 queued/blocked/decision 字段也不应崩溃
    const legacy = { ...base, counts: { ...base.counts } } as typeof base
    delete (legacy.counts as Partial<typeof legacy.counts>).queued
    delete (legacy.counts as Partial<typeof legacy.counts>).blocked
    expect(describeDelegationSummary(legacy).label).toContain('协作')
  })

  it('渲染为 role=status 的状态徽标', () => {
    render(<TurnDelegationSummary summary={base} />)
    const badge = screen.getByRole('status')
    expect(badge.getAttribute('data-delegation-children')).toBe('2')
    expect(badge.getAttribute('data-delegation-complete')).toBe('false')
    expect(badge.textContent).toContain('协作')
  })
})

it('历史批次中两份部分报告和两次超时不重复计为失败', () => {
  const display = describeDelegationSummary({
    ...base,
    children: [
      ...base.children.map((child) => ({ ...child, status: 'failed' as const, deliveryStatus: 'partial' as const })),
      ...base.children.map((child) => ({ ...child, status: 'timeout' as const, deliveryStatus: 'timeout' as const })),
    ],
    counts: { ...base.counts, total: 4, failed: 2, timeout: 2, conflictOrPartial: 2, done: 0, verified: 0, unverified: 0 },
  })
  expect(display.label).toContain('0/4 完成，2 部分交付，2 超时')
  expect(display.label).not.toContain('失败')
  expect(display.tone).toBe('warning')
})
