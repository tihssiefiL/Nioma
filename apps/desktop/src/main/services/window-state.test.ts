import { describe, expect, it, vi } from 'vitest'
import { applyWindowState, readWindowState } from './window-state'

function fakeWindow(options: { maximized?: boolean; fullScreen?: boolean } = {}) {
  const maximize = vi.fn()
  const setFullScreen = vi.fn()
  return {
    maximize,
    setFullScreen,
    isMaximized: () => options.maximized ?? false,
    isFullScreen: () => options.fullScreen ?? false,
  }
}

describe('applyWindowState', () => {
  it('leaves a normal window alone', () => {
    const win = fakeWindow()
    applyWindowState(win, 'normal')
    applyWindowState(win, undefined)
    expect(win.maximize).not.toHaveBeenCalled()
    expect(win.setFullScreen).not.toHaveBeenCalled()
  })

  it('re-maximizes a window that was zoomed when it closed', () => {
    const win = fakeWindow()
    applyWindowState(win, 'maximized')
    expect(win.maximize).toHaveBeenCalledTimes(1)
    expect(win.setFullScreen).not.toHaveBeenCalled()
  })

  it('restores native fullscreen instead of zooming', () => {
    const win = fakeWindow()
    applyWindowState(win, 'fullscreen')
    expect(win.setFullScreen).toHaveBeenCalledWith(true)
    expect(win.maximize).not.toHaveBeenCalled()
  })
})

describe('readWindowState', () => {
  it('reports normal for an ordinary window', () => {
    expect(readWindowState(fakeWindow())).toBe('normal')
  })

  it('reports maximized for a zoomed window', () => {
    expect(readWindowState(fakeWindow({ maximized: true }))).toBe('maximized')
  })

  it('prefers fullscreen over maximized', () => {
    expect(readWindowState(fakeWindow({ maximized: true, fullScreen: true }))).toBe('fullscreen')
  })
})
