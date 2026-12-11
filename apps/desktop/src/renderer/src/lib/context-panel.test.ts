import { describe, expect, it } from 'vitest'
import {
  CLOSED_CONTEXT_PANEL,
  contextPanelReducer,
  isContextPanelOpen,
  type ContextPanelState,
} from './context-panel'

function run(actions: Parameters<typeof contextPanelReducer>[1][]): ContextPanelState {
  return actions.reduce(contextPanelReducer, CLOSED_CONTEXT_PANEL)
}

describe('context panel state', () => {
  it('opens on hover and closes again once the pointer leaves', () => {
    const hovered = run([{ type: 'hover', value: true }])
    expect(isContextPanelOpen(hovered)).toBe(true)
    expect(isContextPanelOpen(contextPanelReducer(hovered, { type: 'hover', value: false }))).toBe(false)
  })

  it('keeps the panel open while focus is inside it', () => {
    expect(isContextPanelOpen(run([{ type: 'focus', value: true }]))).toBe(true)
  })

  it('stays open while hover holds even after focus leaves', () => {
    const state = run([
      { type: 'hover', value: true },
      { type: 'focus', value: true },
      { type: 'focus', value: false },
    ])
    expect(isContextPanelOpen(state)).toBe(true)
  })

  it('resets everything when the visible session changes', () => {
    const state = run([{ type: 'hover', value: true }, { type: 'focus', value: true }, { type: 'reset' }])
    expect(state).toEqual(CLOSED_CONTEXT_PANEL)
  })

  it('returns the same object when an action changes nothing', () => {
    const hovered = run([{ type: 'hover', value: true }])
    expect(contextPanelReducer(hovered, { type: 'hover', value: true })).toBe(hovered)
    expect(contextPanelReducer(CLOSED_CONTEXT_PANEL, { type: 'reset' })).toBe(CLOSED_CONTEXT_PANEL)
  })
})
