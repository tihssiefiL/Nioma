// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import type { UpdateCheckResult } from '@nioma/protocol'
import { startupUpdateTarget, useStartupUpdateCheck } from './startup-update'

/**
 * 启动时的更新检查。
 *
 * 只锁时机与「查几次」：什么时候该发请求（渠道还没读完 / 首次安装都不发）、
 * 是否每次启动只发一次、失败是否静默。网络与版本比较在 main 的 update-check.test。
 */

const available: UpdateCheckResult = {
  status: 'available',
  currentVersion: '0.1.0',
  latestVersion: '0.2.0',
  releasesUrl: 'https://github.com/tihssiefiL/Nioma/releases/tag/v0.2.0',
}

const upToDate: UpdateCheckResult = {
  status: 'up-to-date',
  currentVersion: '0.1.0',
  latestVersion: '0.1.0',
  releasesUrl: 'https://github.com/tihssiefiL/Nioma/releases',
}

function installBridge(check: () => Promise<UpdateCheckResult>) {
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { update: { check: vi.fn(check) } },
  })
  return window.nioma.update.check as unknown as ReturnType<typeof vi.fn>
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  delete (window as { nioma?: unknown }).nioma
})

describe('useStartupUpdateCheck', () => {
  it('waits for the channel list before checking', async () => {
    const check = installBridge(async () => upToDate)
    const onResult = vi.fn()

    const { rerender } = renderHook(
      ({ channels }: { channels: readonly unknown[] | null }) =>
        useStartupUpdateCheck({ channels, onResult }),
      { initialProps: { channels: null as readonly unknown[] | null } },
    )
    expect(check).not.toHaveBeenCalled()

    rerender({ channels: [{ id: 'c1' }] })
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(upToDate))
    expect(check).toHaveBeenCalledTimes(1)
  })

  it('stays quiet on a first install where no channel is configured yet', () => {
    const check = installBridge(async () => upToDate)
    const onResult = vi.fn()

    const { rerender } = renderHook(
      ({ channels }: { channels: readonly unknown[] }) =>
        useStartupUpdateCheck({ channels, onResult }),
      { initialProps: { channels: [] as readonly unknown[] } },
    )
    rerender({ channels: [] })

    expect(check).not.toHaveBeenCalled()
    expect(onResult).not.toHaveBeenCalled()
  })

  it('checks once per launch even when the channel list is re-read', async () => {
    const check = installBridge(async () => upToDate)
    const onResult = vi.fn()

    const { rerender } = renderHook(
      ({ channels }: { channels: readonly unknown[] }) =>
        useStartupUpdateCheck({ channels, onResult }),
      { initialProps: { channels: [{ id: 'c1' }] } },
    )
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))

    // 渠道列表重新拉取会换成新数组，但这仍是同一次启动。
    rerender({ channels: [{ id: 'c1' }] })
    rerender({ channels: [{ id: 'c1' }, { id: 'c2' }] })

    expect(check).toHaveBeenCalledTimes(1)
    expect(onResult).toHaveBeenCalledTimes(1)
  })

  it('retries a failed launch and stops after success', async () => {
    vi.useFakeTimers()
    const check = installBridge(async () => available).mockRejectedValueOnce(new Error('offline'))
    const onResult = vi.fn()
    renderHook(() => useStartupUpdateCheck({ channels: [{}], onResult }))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(onResult).toHaveBeenCalledWith(available)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(500_000)
    expect(check).toHaveBeenCalledTimes(2)
  })

  it('rechecks on reconnect and cancels scheduled work on unmount', async () => {
    vi.useFakeTimers()
    const check = installBridge(async () => { throw new Error('offline') })
    const { unmount } = renderHook(() => useStartupUpdateCheck({ channels: [{}], onResult: vi.fn() }))
    await vi.advanceTimersByTimeAsync(1)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(1)
    expect(check).toHaveBeenCalledTimes(2)
    unmount()
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(500_000)
    expect(check).toHaveBeenCalledTimes(2)
  })

  it('swallows a failed check so an offline launch stays quiet', async () => {
    const check = installBridge(async () => {
      throw new Error('UPDATE_NETWORK: 无法连接 GitHub')
    })
    const onResult = vi.fn()

    renderHook(() =>
      useStartupUpdateCheck({ channels: [{ id: 'c1' }], onResult }),
    )

    await waitFor(() => expect(check).toHaveBeenCalledTimes(1))
    expect(onResult).not.toHaveBeenCalled()
  })
})

describe('startupUpdateTarget', () => {
  it('only sends the user to About when a new version exists', () => {
    expect(startupUpdateTarget(available)).toBe('about')
    expect(startupUpdateTarget(upToDate)).toBeNull()
    expect(startupUpdateTarget({ ...upToDate, status: 'no-release', latestVersion: undefined })).toBeNull()
    expect(startupUpdateTarget(null)).toBeNull()
  })
})
