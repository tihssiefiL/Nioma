// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_ANALYSIS_BUDGET, type AnalysisBudget } from '@nioma/protocol'
import { NotificationHost, destroyNotifications } from '../ui'
import { AnalysisBudgetPanel } from './AnalysisBudgetPanel'

function installBridge(budget: AnalysisBudget = DEFAULT_ANALYSIS_BUDGET) {
  const setBudget = vi.fn(async (patch: Partial<AnalysisBudget>) => ({ ...budget, ...patch }))
  const read = vi.fn(async () => budget)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { analysis: { budget: read, setBudget } },
  })
  return { read, setBudget }
}

afterEach(() => {
  cleanup()
  destroyNotifications()
  delete (window as { nioma?: unknown }).nioma
})

describe('AnalysisBudgetPanel', () => {
  it('shows the host budget instead of the protocol defaults', async () => {
    installBridge({ ...DEFAULT_ANALYSIS_BUDGET, maxRounds: 2, waveTimeoutMinutes: 30 })
    render(<AnalysisBudgetPanel />)

    // 读取期间先说清楚在等，而不是闪一下默认值再跳成真实值。
    expect(screen.getByText('正在读取执行预算…')).toBeTruthy()
    const rounds = await screen.findByLabelText('讨论轮次上限')
    expect(rounds.textContent).toContain('2 轮')
    expect((await screen.findByLabelText('单波等待上限')).textContent).toContain('30 分钟')
  })

  it('saves a change immediately and reports what changed', async () => {
    const { setBudget } = installBridge()
    render(
      <>
        <AnalysisBudgetPanel />
        <NotificationHost />
      </>,
    )

    fireEvent.click(await screen.findByLabelText('讨论轮次上限'))
    fireEvent.click(await screen.findByRole('option', { name: '2 轮' }))

    await waitFor(() => expect(setBudget).toHaveBeenCalledTimes(1))
    expect(setBudget.mock.calls[0]?.[0]).toEqual({ maxRounds: 2 })
    expect(await screen.findByText('设置已保存')).toBeTruthy()
  })

  it('restores the previous value and explains the failure when saving fails', async () => {
    const setBudget = vi.fn(async () => {
      throw new Error('DISK_FULL: 磁盘空间不足')
    })
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: { analysis: { budget: vi.fn(async () => DEFAULT_ANALYSIS_BUDGET), setBudget } },
    })
    render(<AnalysisBudgetPanel />)

    const rounds = await screen.findByLabelText('讨论轮次上限')
    const before = rounds.textContent
    fireEvent.click(rounds)
    fireEvent.click(await screen.findByRole('option', { name: '2 轮' }))

    // 保存失败不能让用户以为上限已经改了：显示值退回，错误说清楚。
    expect(await screen.findByText(/磁盘空间不足/)).toBeTruthy()
    expect(screen.getByLabelText('讨论轮次上限').textContent).toBe(before)
  })

  it('turns independent verification off through the same save path', async () => {
    const { setBudget } = installBridge()
    render(<AnalysisBudgetPanel />)

    const toggle = (await screen.findByRole('checkbox', { name: /启用/ })) as HTMLInputElement
    expect(toggle.checked).toBe(true)
    fireEvent.click(toggle)

    await waitFor(() => expect(setBudget).toHaveBeenCalledWith({ runVerification: false }))
  })

  it('sends the whole default budget when restoring', async () => {
    const { setBudget } = installBridge({ ...DEFAULT_ANALYSIS_BUDGET, maxRounds: 1, runVerification: false })
    render(<AnalysisBudgetPanel />)

    fireEvent.click(await screen.findByRole('button', { name: '恢复默认' }))
    await waitFor(() => expect(setBudget).toHaveBeenCalledWith(DEFAULT_ANALYSIS_BUDGET))
  })

  it('reports a read failure instead of silently showing defaults', async () => {
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        analysis: {
          budget: vi.fn(async () => {
            throw new Error('IO: 读取失败')
          }),
          setBudget: vi.fn(),
        },
      },
    })
    render(<AnalysisBudgetPanel />)

    expect(await screen.findByText(/读取失败/)).toBeTruthy()
  })
})