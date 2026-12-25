// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { CredentialProtectionStatus } from '@nioma/protocol'
import { CredentialProtectionNotice } from './CredentialProtectionNotice'

function status(overrides: Partial<CredentialProtectionStatus> = {}): CredentialProtectionStatus {
  return {
    state: 'ready',
    backend: 'keychain',
    available: true,
    memoryOnly: false,
    persistedReadable: true,
    activeVersion: 'v2',
    legacyBackup: false,
    unreadableEntries: 0,
    message: '凭据由系统保护（macOS 钥匙串）',
    ...overrides,
  }
}

function installBridge(credentials?: {
  status: () => Promise<CredentialProtectionStatus>
  retry: () => Promise<CredentialProtectionStatus>
  onChanged?: (listener: (next: CredentialProtectionStatus) => void) => () => void
}): void {
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: credentials ? { credentials } : {},
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  delete (window as { nioma?: unknown }).nioma
})

describe('CredentialProtectionNotice', () => {
  it('正常就绪时不显示任何提示，不打扰用户', async () => {
    installBridge({
      status: vi.fn(async () => status()),
      retry: vi.fn(async () => status()),
      onChanged: vi.fn(() => () => {}),
    })
    const { container } = render(<CredentialProtectionNotice />)
    await waitFor(() => expect(container.firstChild).toBeNull())
  })

  it('全新安装尚未保存凭据不显示提示', async () => {
    installBridge({
      status: vi.fn(async () =>
        status({
          state: 'fresh',
          activeVersion: 'none',
          message: '尚未保存凭据',
        }),
      ),
      retry: vi.fn(async () => status()),
    })
    const { container } = render(<CredentialProtectionNotice />)
    await waitFor(() => expect(container.firstChild).toBeNull())
  })

  it('系统保护不可用时显示说明与重试解锁入口；重试成功提示消失', async () => {
    const retry = vi.fn(async () => status())
    const unavailable = status({
      state: 'unavailable',
      available: false,
      memoryOnly: true,
      persistedReadable: false,
      activeVersion: 'v2',
      message: 'CREDENTIAL_STORE_UNAVAILABLE: 系统凭据保护不可用，请解锁系统钥匙串后重试',
      hint: '已保存的凭据暂时无法读取，原数据不会被覆盖；新填写的凭据仅本次会话有效。',
    })
    installBridge({
      status: vi.fn(async () => unavailable),
      retry,
      onChanged: vi.fn(() => () => {}),
    })

    render(<CredentialProtectionNotice />)
    const notice = await screen.findByRole('status')
    expect(notice.dataset.credentialState).toBe('unavailable')
    expect(notice.className).toContain('warn')
    expect(screen.getByText(unavailable.message)).toBeTruthy()
    expect(screen.getByText(unavailable.hint!)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '重试解锁' }))
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('重试失败时保留状态并显示错误', async () => {
    const unavailable = status({
      state: 'unavailable',
      available: false,
      memoryOnly: true,
      persistedReadable: false,
      message: 'CREDENTIAL_STORE_UNAVAILABLE: 系统凭据保护不可用',
    })
    const retry = vi.fn(async () => {
      throw new Error("Error invoking remote method 'credentials:retry': Error: 重试失败")
    })
    installBridge({
      status: vi.fn(async () => unavailable),
      retry,
      onChanged: vi.fn(() => () => {}),
    })

    render(<CredentialProtectionNotice />)
    await screen.findByRole('status')
    fireEvent.click(screen.getByRole('button', { name: '重试解锁' }))
    await waitFor(() => expect(screen.getByText('重试失败')).toBeTruthy())
    expect(screen.getByRole('status').dataset.credentialState).toBe('unavailable')
  })

  it('密钥缺失与数据损坏使用 error 色调并提供重新检查入口', async () => {
    for (const state of ['key-missing', 'corrupt'] as const) {
      const retry = vi.fn(async () => status())
      installBridge({
        status: vi.fn(async () =>
          status({
            state,
            memoryOnly: true,
            persistedReadable: false,
            message:
              state === 'key-missing'
                ? 'CREDENTIAL_KEY_MISSING: 凭据密钥缺失或损坏，原数据已保留'
                : 'CREDENTIAL_DATA_CORRUPT: 凭据数据损坏或校验失败，原数据已保留',
          }),
        ),
        retry,
        onChanged: vi.fn(() => () => {}),
      })
      render(<CredentialProtectionNotice />)
      const notice = await screen.findByRole('status')
      expect(notice.className).toContain('error')
      expect(notice.dataset.credentialState).toBe(state)
      fireEvent.click(screen.getByRole('button', { name: '重新检查' }))
      await waitFor(() => expect(retry).toHaveBeenCalledTimes(1))
      cleanup()
      delete (window as { nioma?: unknown }).nioma
    }
  })

  it('旧版密钥与密文仍在磁盘时给出风险提示和清理入口', async () => {
    const retry = vi.fn(async () =>
      status({
        legacyBackup: false,
        message: '凭据由系统保护（macOS 钥匙串）',
        hint: undefined,
      }),
    )
    installBridge({
      status: vi.fn(async () =>
        status({
          legacyBackup: true,
          hint: 'CREDENTIAL_LEGACY_BACKUP: 旧版凭据副本仍在磁盘，请勿复制配置目录',
        }),
      ),
      retry,
      onChanged: vi.fn(() => () => {}),
    })

    render(<CredentialProtectionNotice />)
    const notice = await screen.findByRole('status')
    expect(notice.dataset.credentialState).toBe('ready')
    expect(screen.getByText(/旧版凭据副本仍在磁盘/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清理旧版副本' }))
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('有损坏条目时显示提示，并随推送状态刷新', async () => {
    let push: ((next: CredentialProtectionStatus) => void) | undefined
    installBridge({
      status: vi.fn(async () =>
        status({
          unreadableEntries: 1,
          hint: '有 1 条凭据条目无法解密，原密文已保留，其余条目不受影响',
        }),
      ),
      retry: vi.fn(async () => status()),
      onChanged: (listener) => {
        push = listener
        return () => {
          push = undefined
        }
      },
    })

    render(<CredentialProtectionNotice />)
    await screen.findByText(/有 1 条凭据条目无法解密/)
    await act(async () => push?.(status()))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('临时模式：提示明确说明仅本次会话有效、恢复后不自动保存且不覆盖已保存凭据', async () => {
    const hint =
      '新填写的凭据仅本次会话有效，不会写入磁盘，恢复后也不会自动保存，也不会覆盖已保存的凭据；如需持久保存请重新填写。'
    const retry = vi.fn(async () => status())
    installBridge({
      status: vi.fn(async () =>
        status({
          state: 'unavailable',
          available: false,
          memoryOnly: true,
          persistedReadable: false,
          activeVersion: 'v2',
          message: 'CREDENTIAL_STORE_UNAVAILABLE: 系统凭据保护不可用，请解锁系统钥匙串后重试',
          hint,
        }),
      ),
      retry,
      onChanged: vi.fn(() => () => {}),
    })

    render(<CredentialProtectionNotice />)
    const notice = await screen.findByRole('status')
    expect(notice.dataset.memoryOnly).toBe('true')
    expect(screen.getByText(hint)).toBeTruthy()
    expect(screen.getByRole('button', { name: '重试解锁' })).toBeTruthy()
  })

  it('非临时模式（就绪但需提醒）不标记为临时模式', async () => {
    installBridge({
      status: vi.fn(async () =>
        status({
          legacyBackup: true,
          hint: 'CREDENTIAL_LEGACY_BACKUP: 旧版凭据副本仍在磁盘，请勿复制配置目录',
        }),
      ),
      retry: vi.fn(async () => status()),
      onChanged: vi.fn(() => () => {}),
    })

    render(<CredentialProtectionNotice />)
    const notice = await screen.findByRole('status')
    expect(notice.dataset.memoryOnly).toBe('false')
  })

  it('没有 bridge 时静默不渲染，不抛异常', () => {
    installBridge()
    const { container } = render(<CredentialProtectionNotice />)
    expect(container.firstChild).toBeNull()
  })
})
