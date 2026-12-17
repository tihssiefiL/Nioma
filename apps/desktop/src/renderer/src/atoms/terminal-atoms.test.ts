import { describe, expect, it } from 'vitest'
import { createStore } from 'jotai'
import {
  activeTabCount,
  projectTabs,
  terminalActiveAtom,
  terminalExpandedAtom,
  terminalHeightAtom,
  terminalMetaAtom,
  terminalShellPrefsAtom,
  terminalTabsAtom,
  type TerminalTabMeta,
} from './terminal-atoms'

function meta(id: string, projectId: string, seq: number, state: TerminalTabMeta['state'] = 'running'): TerminalTabMeta {
  return {
    id,
    projectId,
    profileId: 'login',
    shellLabel: '默认（登录 Shell）',
    cwdRel: '',
    createdAt: 1,
    seq,
    name: `默认（登录 Shell） ${seq}`,
    customName: false,
    state,
    detail: null,
    unread: false,
  }
}

describe('terminal atoms', () => {
  it('keeps per-project tab order and active selection', () => {
    const store = createStore()
    expect(store.get(terminalTabsAtom)).toEqual({})
    expect(store.get(terminalActiveAtom)).toEqual({})
    expect(store.get(terminalExpandedAtom)).toEqual({})
    expect(store.get(terminalHeightAtom)).toBe(260)
    expect(store.get(terminalShellPrefsAtom)).toEqual({})

    const a = meta('a', 'p1', 1)
    const b = meta('b', 'p1', 2)
    const c = meta('c', 'p2', 1)
    store.set(terminalMetaAtom, { a, b, c })
    store.set(terminalTabsAtom, { p1: ['a', 'b'], p2: ['c'] })
    expect(projectTabs(store.get(terminalMetaAtom), store.get(terminalTabsAtom), 'p1').map((t) => t.id)).toEqual([
      'a',
      'b',
    ])
    expect(projectTabs(store.get(terminalMetaAtom), store.get(terminalTabsAtom), null)).toEqual([])
  })

  it('counts starting, running and unconfirmed closing tabs as active', () => {
    const table: Record<string, TerminalTabMeta> = {
      a: meta('a', 'p1', 1, 'running'),
      b: meta('b', 'p1', 2, 'starting'),
      c: meta('c', 'p1', 3, 'closing'),
      d: meta('d', 'p1', 4, 'exited'),
      e: meta('e', 'p1', 5, 'failed'),
      f: meta('f', 'p1', 6, 'reserved'),
    }
    expect(activeTabCount(table)).toBe(3)
  })
})
