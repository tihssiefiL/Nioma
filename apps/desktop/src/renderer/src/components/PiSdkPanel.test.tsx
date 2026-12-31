// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConfirmHost } from '../ui'
import { PiSdkPanel } from './PiSdkPanel'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('checks the official version, pins installation to the displayed version and offers restore', async () => {
  const base = { current: '1.9.0', builtin: '1.9.0', selected: '1.9.0', installed: [], policy: 'off', busy: false }
  const piSdk = vi.fn()
    .mockResolvedValueOnce(base)
    .mockResolvedValueOnce({ ...base, latest: '1.12.0' })
    .mockResolvedValueOnce({ ...base, latest: '1.12.0', selected: '1.12.0', installed: ['1.12.0'] })
    .mockResolvedValueOnce(base)
  vi.stubGlobal('nioma', { piSdk })
  render(<><ConfirmHost /><PiSdkPanel /></>)
  fireEvent.click(await screen.findByText('检查 SDK 更新'))
  fireEvent.click(await screen.findByText('安装 1.12.0'))
  expect(piSdk).toHaveBeenLastCalledWith({ action: 'install', version: '1.12.0' })
  expect((await screen.findByRole('status')).textContent).toContain('下次启动')
  fireEvent.click(screen.getByText('恢复内置版本'))
  expect(piSdk).toHaveBeenLastCalledWith({ action: 'select', version: '1.9.0' })
  await screen.findByText(/尚未检查/)
})

it('shows the proposed versions before sending a cleanup request', async () => {
  const base = { current: '1.15.0', builtin: '1.12.0', selected: '1.15.0', installed: ['1.15.0'], policy: 'off', busy: false }
  const piSdk = vi.fn()
    .mockResolvedValueOnce({ ...base, removable: ['1.13.0'] })
    .mockResolvedValueOnce({ ...base, removable: [], cleanupMessage: '已清理 Pi SDK 1.13.0' })
  vi.stubGlobal('nioma', { piSdk })
  render(<><ConfirmHost /><PiSdkPanel /></>)
  fireEvent.click(await screen.findByText('清理旧版本（1）'))
  expect(await screen.findByText(/将从本机删除 1.13.0/)).toBeTruthy()
  expect(piSdk).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('确认清理'))
  expect(await screen.findByText('已清理 Pi SDK 1.13.0')).toBeTruthy()
  expect(piSdk).toHaveBeenLastCalledWith({ action: 'cleanup', versions: ['1.13.0'] })
})
