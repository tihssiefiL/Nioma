/**
 * Open/close state for the context-usage panel under the composer.
 *
 * A pure hover panel is unusable here: the numbers are the reason the user
 * opens it, and reading them costs a pointer move. So hover opens it, leaving
 * closes it after a grace delay, and an explicit click pins it open until the
 * user clicks elsewhere, presses Escape, or switches sessions.
 */
export interface ContextPanelState {
  /** Pointer is over the trigger or the panel. */
  hovered: boolean
  /** Keyboard focus is inside the trigger or the panel. */
  focused: boolean
  /** Clicked open: survives the pointer leaving. */
  pinned: boolean
}

/** A platform-wide closed state; the reducer keeps returning this exact object
 * when nothing changes so React can skip re-rendering. */
export const CLOSED_CONTEXT_PANEL: ContextPanelState = {
  hovered: false,
  focused: false,
  pinned: false,
}

export type ContextPanelAction =
  | { type: 'hover'; value: boolean }
  | { type: 'focus'; value: boolean }
  | { type: 'togglePin' }
  | { type: 'unpin' }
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
    case 'togglePin':
      return { ...state, pinned: !state.pinned }
    case 'unpin':
      return state.pinned ? { ...state, pinned: false } : state
    case 'reset':
      return isContextPanelClosed(state) ? state : CLOSED_CONTEXT_PANEL
  }
}

export function isContextPanelOpen(state: ContextPanelState): boolean {
  return state.pinned || state.hovered || state.focused
}

export function isContextPanelClosed(state: ContextPanelState): boolean {
  return !isContextPanelOpen(state)
}
