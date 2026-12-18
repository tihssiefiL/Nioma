// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { UsageSummary } from '@nioma/protocol'
import { UsagePanel, formatCompact, formatDuration } from './UsagePanel'

function installBridge(summary: UsageSummary | Promise<UsageSummary>) {
  const usageSummary = vi.fn(() => Promise.resolve(summary))
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      usage: { summary: usageSummary },
      projects: { list: vi.fn(async () => []) },
      channels: { list: vi.fn(async () => []) },
    },
  })
  return usageSummary
}

const summary: UsageSummary = {
  generatedAt: 1,
  range: '30d',
  totals: {
    turns: 3,
    sessions: 2,
    input: 120,
    output: 30,
    cacheRead: 40,
    cacheWrite: 5,
    cacheHitRate: 0.25,
    durationMs: 125_000,
    activeDays: 2,
  },
  days: [{ date: '2026-01-10', startAt: 1, input: 120, output: 30, cacheRead: 40, cacheWrite: 5, total: 195, turns: 3 }],
  models: [{ key: 'm1', label: 'm1', input: 120, output: 30, cacheRead: 40, cacheWrite: 5, total: 195, turns: 3, sessions: 2, durationMs: 125_000 }],
  channels: [{ key: 'c1', label: '渠道一', input: 120, output: 30, cacheRead: 40, cacheWrite: 5, total: 195, turns: 3, sessions: 2, durationMs: 125_000 }],
  projects: [{ key: 'p1', label: '项目一', input: 120, output: 30, cacheRead: 40, cacheWrite: 5, total: 195, turns: 3, sessions: 2, durationMs: 125_000 }],
  sources: [{ key: 'user', label: '本人对话', input: 120, output: 30, cacheRead: 40, cacheWrite: 5, total: 195, turns: 3, sessions: 2, durationMs: 125_000 }],
  hours: Array.from({ length: 24 }, (_, hour) => ({ hour, turns: hour === 9 ? 3 : 0, total: hour === 9 ? 195 : 0 })),
  weekdayHours: Array.from({ length: 168 }, (_, index) => ({ weekday: Math.floor(index / 24), hour: index % 24, turns: 0, total: 0 })),
  firstAt: 1,
  lastAt: 2,
  estimatedEntries: 1,
}

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('UsagePanel', () => {
  it('renders KPIs, charts and the estimated note', async () => {
    const usageSummary = installBridge(summary)
    render(<UsagePanel now={1_000_000} />)
    expect(await screen.findByText('总 Token')).toBeTruthy()
    expect(screen.getByText('25.0%')).toBeTruthy()
    expect(screen.getByLabelText('每日 Token 趋势')).toBeTruthy()
    expect(screen.getByLabelText('星期与小时使用分布热力图')).toBeTruthy()
    expect(screen.getByText(/含 1 条由老会话差分回填的估算记录/)).toBeTruthy()
    await waitFor(() => expect(usageSummary).toHaveBeenCalledWith(expect.objectContaining({ range: '30d' })))
    // 不展示费用：连 KPI 里也不出现「费用」字样（顶部说明除外）。
    expect(screen.queryByText('费用')).toBeNull()
  })

  it('shows an empty state instead of drawing zero charts', async () => {
    installBridge({
      ...summary,
      totals: { ...summary.totals, turns: 0, sessions: 0, activeDays: 0 },
      estimatedEntries: 0,
    })
    render(<UsagePanel now={1_000_000} />)
    expect(await screen.findByText('这个时间范围内还没有用量记录。')).toBeTruthy()
    expect(screen.queryByLabelText('每日 Token 趋势')).toBeNull()
  })

  it('shows an error message when the IPC call fails', async () => {
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        usage: { summary: vi.fn(async () => Promise.reject(new Error('boom'))) },
        projects: { list: vi.fn(async () => []) },
        channels: { list: vi.fn(async () => []) },
      },
    })
    render(<UsagePanel now={1_000_000} />)
    expect(await screen.findByText(/读取用量统计失败|boom/)).toBeTruthy()
  })
})

describe('usage formatters', () => {
  it('formats compact tokens and durations', () => {
    expect(formatCompact(12345)).toBe('1.23 万')
    expect(formatDuration(125_000)).toBe('2 分 5 秒')
    expect(formatDuration(0)).toBe('0 秒')
  })
})

it('shows latency and generation rate in the performance table', async () => {
  installBridge({ ...summary, performance: [{
    key: 'a', channel: 'A', provider: 'P', model: 'M', samples: 2,
    medianMs: 230, p95Ms: 410, meanDurationMs: 1500, tokensPerSecond: 20,
  }] })
  render(<UsagePanel />)
  const table = await screen.findByRole('table', { name: '模型性能' })
  expect(table.textContent).toContain('0.23 s')
  expect(table.textContent).toContain('20.0 tok/s')
})
