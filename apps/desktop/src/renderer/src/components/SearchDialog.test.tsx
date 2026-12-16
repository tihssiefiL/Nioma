// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import { searchOpenAtom, searchQuerySeedAtom } from '../atoms/ui-atoms'
import { SearchDialog } from './SearchDialog'

beforeEach(() => {
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      session: {
        search: vi.fn(async () => ({ hits: [], scanned: 0, skipped: 0, truncated: false })),
      },
    },
  })
  getDefaultStore().set(searchOpenAtom, true)
  getDefaultStore().set(searchQuerySeedAtom, '所选文字')
})

afterEach(() => {
  cleanup()
  getDefaultStore().set(searchOpenAtom, false)
  getDefaultStore().set(searchQuerySeedAtom, null)
  delete (window as { nioma?: unknown }).nioma
})

describe('SearchDialog', () => {
  it('prefills the search box from a selection seed and consumes it once', async () => {
    render(<SearchDialog />)

    const input = screen.getByLabelText('搜索关键词') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('所选文字'))
    await waitFor(() =>
      expect(window.nioma.session.search).toHaveBeenCalledWith({
        query: '所选文字',
        limit: 60,
        perSessionLimit: 5,
      }),
    )
    expect(getDefaultStore().get(searchQuerySeedAtom)).toBeNull()
  })
})
