// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { EnvironmentReport } from '@nioma/protocol'
import { EnvironmentPanel } from './EnvironmentPanel'

/**
 * 环境检查的过渡状态：首次检查显示占位文案；重新检查期间旧结果变淡（is-checking）。
 */

const report: EnvironmentReport = {
  tools: [{ command: 'node', path: '/usr/bin/node', version: 'v24.0.0' }],
  variables: [{ name: 'PATH', value: '/usr/bin' }],
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function installBridge(environment: () => Promise<EnvironmentReport>): void {
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { diagnostics: { environment } },
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('EnvironmentPanel', () => {
  it('首次检查结果回来前显示过渡文案', async () => {
    const pending = deferred<EnvironmentReport>()
    installBridge(() => pending.promise)
    render(<EnvironmentPanel />)

    expect(screen.getByText('正在检查命令行工具与环境变量…')).toBeTruthy()
    expect(screen.getByRole('button', { name: '检查中…' })).toBeTruthy()

    await act(async () => pending.resolve(report))

    await waitFor(() => expect(screen.getByText('v24.0.0')).toBeTruthy())
    expect(screen.queryByText('正在检查命令行工具与环境变量…')).toBeNull()
    expect(screen.getByRole('button', { name: '重新检查' })).toBeTruthy()
  })

  it('重新检查期间旧结果带 is-checking，查完恢复', async () => {
    const first = deferred<EnvironmentReport>()
    const second = deferred<EnvironmentReport>()
    let call = 0
    installBridge(() => (++call === 1 ? first.promise : second.promise))
    render(<EnvironmentPanel />)
    await act(async () => first.resolve(report))
    await waitFor(() => expect(screen.getByText('v24.0.0')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '重新检查' }))

    const result = screen.getByLabelText('命令行工具').parentElement
    expect(result?.classList.contains('is-checking')).toBe(true)

    await act(async () => second.resolve(report))
    await waitFor(() => expect(result?.classList.contains('is-checking')).toBe(false))
  })
})
