// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import { activeSessionIdAtom, modeAtom } from '../atoms/session-atoms'
import { linkOpenModeAtom, sidePanelTabAtom } from '../atoms/ui-atoms'
import { Markdown } from './Markdown'

let navigate: ReturnType<typeof vi.fn>
let openWindow: ReturnType<typeof vi.fn>
let originalOpen: typeof window.open

beforeEach(() => {
  const store = getDefaultStore()
  store.set(modeAtom, 'agent')
  store.set(activeSessionIdAtom, 'sess-1')
  store.set(sidePanelTabAtom, 'files')
  store.set(linkOpenModeAtom, 'in-app')

  navigate = vi.fn(async () => null)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { page: { navigate } },
  })
  originalOpen = window.open
  openWindow = vi.fn()
  window.open = openWindow as unknown as typeof window.open
})

afterEach(() => {
  cleanup()
  window.open = originalOpen
  const store = getDefaultStore()
  store.set(activeSessionIdAtom, null)
  store.set(modeAtom, 'chat')
  store.set(linkOpenModeAtom, 'in-app')
})

describe('Markdown links', () => {
  it('opens clicks in the Nioma browser by default and offers the system browser on hover', async () => {
    render(<Markdown text="[文档](https://example.com/a)" />)

    const link = screen.getByRole('link', { name: '文档' })
    expect(screen.getByRole('button', { name: '通过系统默认浏览器打开' })).toBeTruthy()

    fireEvent.click(link)
    expect(navigate).toHaveBeenCalledWith('sess-1', 'https://example.com/a')
    await waitFor(() => expect(getDefaultStore().get(sidePanelTabAtom)).toBe('page'))
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('uses the alternate button for the system browser without triggering the default', () => {
    render(<Markdown text="[文档](https://example.com/a)" />)

    fireEvent.click(screen.getByRole('button', { name: '通过系统默认浏览器打开' }))
    expect(openWindow).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('follows the system-browser preference and offers the Nioma browser as the alternate', () => {
    getDefaultStore().set(linkOpenModeAtom, 'system')
    render(<Markdown text="[文档](https://example.com/a)" />)

    const link = screen.getByRole('link', { name: '文档' })
    fireEvent.click(link)
    expect(openWindow).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer')

    const alternate = screen.getByRole('button', { name: '在 Nioma 浏览器中打开' })
    fireEvent.click(alternate)
    expect(navigate).toHaveBeenCalledWith('sess-1', 'https://example.com/a')
  })

  it('keeps mailto links in the system browser without an alternate action', () => {
    render(<Markdown text="[邮件](mailto:hi@example.com)" />)

    fireEvent.click(screen.getByRole('link', { name: '邮件' }))
    expect(openWindow).toHaveBeenCalledWith('mailto:hi@example.com', '_blank', 'noopener,noreferrer')
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('opens in the Nioma browser in chat mode too', async () => {
    const store = getDefaultStore()
    store.set(modeAtom, 'chat')
    store.set(activeSessionIdAtom, 'chat-1')
    render(<Markdown text="[文档](https://example.com/a)" />)

    fireEvent.click(screen.getByRole('link', { name: '文档' }))
    expect(navigate).toHaveBeenCalledWith('chat-1', 'https://example.com/a')
    await waitFor(() => expect(getDefaultStore().get(sidePanelTabAtom)).toBe('page'))
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('falls back to the system browser when there is no session to host the page panel', () => {
    getDefaultStore().set(activeSessionIdAtom, null)
    render(<Markdown text="[文档](https://example.com/a)" />)

    fireEvent.click(screen.getByRole('link', { name: '文档' }))
    expect(openWindow).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer')
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
  })
})
