/**
 * Open/close state for the context-usage panel under the composer.
 *
 * Hover opens it, leaving closes it after a grace delay, and keyboard focus
 * keeps it open. No explicit "pinned" mode: hover + focus already covers
 * reading the numbers (the panel sits above the pointer, so travelling to it
 * never leaves the open zone), and a pin added a second state machine the
 * user had to learn without changing what the panel shows.
 */
export interface ContextPanelState {
  /** Pointer is over the trigger or the panel. */
  hovered: boolean
  /** Keyboard focus is inside the trigger or the panel. */
  focused: boolean
}

/** A platform-wide closed state; the reducer keeps returning this exact object
 * when nothing changes so React can skip re-rendering. */
export const CLOSED_CONTEXT_PANEL: ContextPanelState = {
  hovered: false,
  focused: false,
}

export type ContextPanelAction =
  | { type: 'hover'; value: boolean }
  | { type: 'focus'; value: boolean }
  | { type: 'reset' }

export function contextPanelReducer(
  state: ContextPanelState,
  action: ContextPanelAction,
): ContextPanelState {
  switch (action.type) {
    case 'hover':
      return state.hovered === action.value ? state : { ...state, hovered: action.value }
    case 'focus':
      return state.focused === action.value ? state : { ...state, focused: action.value }
    case 'reset':
      return isContextPanelClosed(state) ? state : CLOSED_CONTEXT_PANEL
  }
}

export function isContextPanelOpen(state: ContextPanelState): boolean {
  return state.hovered || state.focused
}

export function isContextPanelClosed(state: ContextPanelState): boolean {
  return !isContextPanelOpen(state)
}
