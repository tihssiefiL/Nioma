// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultStore } from 'jotai'
import { destroyNotifications, notificationsAtom } from '../ui'
import { notifySettingsSaved } from './settings-feedback'

beforeEach(() => {
  vi.useFakeTimers()
  destroyNotifications()
})

afterEach(() => {
  vi.useRealTimers()
  destroyNotifications()
})

describe('notifySettingsSaved', () => {
  it('coalesces rapid saves into one toast with the latest description', () => {
    notifySettingsSaved('主题：浅色')
    vi.advanceTimersByTime(300)
    notifySettingsSaved('界面缩放 110%')
    vi.advanceTimersByTime(499)
    expect(getDefaultStore().get(notificationsAtom)).toHaveLength(0)

    vi.advanceTimersByTime(1)
    const items = getDefaultStore().get(notificationsAtom)
    expect(items).toHaveLength(1)
    expect(items[0]?.title).toBe('设置已保存')
    expect(items[0]?.durationMs).toBe(3000)
    expect(items[0]?.description).toBe('界面缩放 110%')
  })

  it('fires a single toast for a lone change', () => {
    notifySettingsSaved()
    vi.advanceTimersByTime(500)
    const items = getDefaultStore().get(notificationsAtom)
    expect(items).toHaveLength(1)
    expect(items[0]?.title).toBe('设置已保存')
    expect(items[0]?.durationMs).toBe(3000)
    expect(items[0]?.description).toBeUndefined()
  })
})