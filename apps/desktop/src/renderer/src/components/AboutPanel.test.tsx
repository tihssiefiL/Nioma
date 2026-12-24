// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { getDefaultStore } from 'jotai'
import type { DiagnosticsReport, UpdateCheckResult, UpdateDownloadPush } from '@nioma/protocol'
import { checkUpdateOnOpenAtom, startupUpdateAtom } from '../atoms/update-atoms'
import { destroyNotifications } from '../ui'
import { AboutPanel } from './AboutPanel'

/**
 * 关于面板与启动检查结果的衔接。
 *
 * 启动时那次检查的结论是「跳到关于」的依据，也是面板首帧的内容：面板拿到它就
 * 直接画出「有新版本」，不再发第二次请求；结论晚到（网络慢）时补上，用户点过
 * 「检查更新」后则以面板自己的结果为准。
 */

const available: UpdateCheckResult = {
  status: 'available',
  currentVersion: '0.1.3',
  releaseNotes: '## 新版亮点\n\n- 快速查找',
  latestVersion: '0.2.0',
  releasesUrl: 'https://github.com/tihssiefiL/Nioma/releases/tag/v0.2.0',
  installer: { name: 'Nioma-0.2.0-arm64.dmg', url: 'https://x/Nioma-0.2.0-arm64.dmg', size: 100 },
}

const report: DiagnosticsReport = {
  generatedAt: 0,
  environment: {
    appVersion: '0.1.3',
    platform: 'darwin',
    arch: 'arm64',
    electron: '45.0.0',
    node: '24.0.0',
    uptimeMinutes: 1,
  },
  counts: { sessions: 0, agentSessions: 0 },
} as DiagnosticsReport

function installBridge(): {
  check: ReturnType<typeof vi.fn>
  openDownloads: ReturnType<typeof vi.fn>
  push: (push: UpdateDownloadPush) => void
} {
  const check = vi.fn(async () => available)
  const openDownloads = vi.fn(async () => true)
  let listener: ((push: UpdateDownloadPush) => void) | null = null
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      diagnostics: { get: vi.fn(async () => report) },
      update: {
        check,
        open: vi.fn(async () => true),
        download: vi.fn(async () => 'dl-1'),
        reveal: vi.fn(async () => true),
        openDownloads,
        onPush: vi.fn((next: (push: UpdateDownloadPush) => void) => {
          listener = next
          return () => {
            listener = null
          }
        }),
      },
    },
  })
  return { check, openDownloads, push: (push) => listener?.(push) }
}

beforeEach(() => {
  destroyNotifications()
  getDefaultStore().set(startupUpdateAtom, null)
})

afterEach(() => {
  cleanup()
  getDefaultStore().set(startupUpdateAtom, null)
  delete (window as { nioma?: unknown }).nioma
})

describe('AboutPanel', () => {
  it('shows bundled history offline and expands the installed version', async () => {
    const { check } = installBridge()
    render(<AboutPanel />)
    const current = await screen.findByRole('button', { name: /v0.1.3.*当前版本/ })
    expect(current.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByText('v0.1.4')).toBeNull()
    const older = screen.getByRole('button', { name: /v0.1.2/ })
    fireEvent.click(older)
    expect(screen.getByText(/检查更新、下载安装包/)).toBeTruthy()
    expect(check).not.toHaveBeenCalled()
  })

  it('shows the startup conclusion without firing another request', async () => {
    const { check } = installBridge()
    getDefaultStore().set(startupUpdateAtom, available)

    render(<AboutPanel />)

    expect(screen.getByText(/有新版本/)).toBeTruthy()
    expect(screen.getByText('快速查找')).toBeTruthy()
    expect(screen.getByText('0.2.0')).toBeTruthy()
    // 首帧就有结论，不必等 diagnostics 回来。
    expect(check).not.toHaveBeenCalled()
  })

  it('picks up a conclusion that arrives after the panel is already open', async () => {
    installBridge()

    render(<AboutPanel />)
    expect(screen.queryByText(/有新版本/)).toBeNull()

    getDefaultStore().set(startupUpdateAtom, available)
    await waitFor(() => expect(screen.getByText(/有新版本/)).toBeTruthy())
  })

  it('says nothing about updates when the launch check found none', async () => {
    const { check } = installBridge()

    render(<AboutPanel />)

    await waitFor(() => expect(screen.getByText('0.1.3')).toBeTruthy())
    expect(screen.queryByText(/有新版本/)).toBeNull()
    expect(check).not.toHaveBeenCalled()
  })

  it('offers to open the downloads directory once the download finishes', async () => {
    const { openDownloads, push } = installBridge()
    getDefaultStore().set(startupUpdateAtom, available)

    render(<AboutPanel />)
    expect(screen.queryByText('打开下载目录')).toBeNull()

    act(() => {
      push({
        type: 'done',
        downloadId: 'dl-1',
        received: 1,
        total: 1,
        path: '/Users/x/Downloads/Nioma-0.2.0-arm64.dmg',
      })
    })

    const button = await screen.findByText('打开下载目录')
    act(() => {
      button.click()
    })
    await waitFor(() => expect(openDownloads).toHaveBeenCalledTimes(1))
  })
})

it('checks once when opened from the version button and consumes the request', async () => {
  const { check } = installBridge()
  getDefaultStore().set(checkUpdateOnOpenAtom, true)
  render(<StrictMode><AboutPanel /></StrictMode>)
  await screen.findByText(/有新版本/)
  expect(check).toHaveBeenCalledTimes(1)
  expect(getDefaultStore().get(checkUpdateOnOpenAtom)).toBe(false)
})
