// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { NotificationHost, notify } from '../ui'
import { TaskAlertBell } from './TaskAlertBell'

afterEach(() => {
  cleanup()
  notify.destroyAll()
})

it('offers sound settings only when restoring alerts at zero volume', () => {
  const props = {
    settings: { enabled: true, volume: 0, systemNotification: false },
    onMuteChange: vi.fn(),
    onAdjustVolume: vi.fn(),
  }
  render(<NotificationHost />)
  const view = render(<TaskAlertBell {...props} muted={false} />)
  const bell = screen.getByRole('button', { name: '静音任务提醒' })
  expect(bell.getAttribute('aria-description')).toContain('音量为 0%')
  fireEvent.click(bell)
  expect(props.onMuteChange).toHaveBeenCalledWith(true)
  expect(screen.queryByText('调整音量')).toBeNull()
  view.rerender(<TaskAlertBell {...props} muted />)
  fireEvent.click(screen.getByRole('button', { name: '恢复任务提醒' }))
  expect(props.onMuteChange).toHaveBeenLastCalledWith(false)
  fireEvent.click(screen.getByText('调整音量'))
  expect(props.onAdjustVolume).toHaveBeenCalledOnce()
})

it.each([[true, 30], [false, 0]] as const)('skips the notice for enabled=%s volume=%s', (enabled, volume) => {
  render(<NotificationHost />)
  render(<TaskAlertBell settings={{ enabled, volume, systemNotification: false }} muted onMuteChange={vi.fn()} onAdjustVolume={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '恢复任务提醒' }))
  expect(screen.queryByText('调整音量')).toBeNull()
})
