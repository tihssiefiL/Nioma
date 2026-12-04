/** Theme preference: fixed dark/light or follow the OS appearance. */
export type ThemeMode = 'dark' | 'light' | 'system'

export interface UiPrefs {
  theme: ThemeMode
}

/** Resolved payload for the synchronous pre-paint bootstrap in preload. */
export interface UiBootstrap {
  theme: ThemeMode
  resolved: 'dark' | 'light'
}

export const UI_IPC = {
  GET: 'ui:get',
  SET: 'ui:set',
  /** ipcRenderer.sendSync channel used before first paint to avoid a flash. */
  GET_SYNC: 'ui:getSync',
} as const

export const THEME_MODES: readonly ThemeMode[] = ['dark', 'light', 'system']

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'dark' || value === 'light' || value === 'system'
}