import { ipcMain, nativeTheme } from 'electron'
import { UI_IPC, isThemeMode } from '@nioma/protocol'
import type { UiBootstrap, UiPrefs } from '@nioma/protocol'
import type { UiPrefsStore } from '../services/ui-prefs-store'

/** Keep native dialogs (project import etc.) in sync with the chosen theme. */
export function applyNativeTheme(mode: UiPrefs['theme']): void {
  nativeTheme.themeSource = mode
}

export function resolveTheme(): 'dark' | 'light' {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

export function registerUiIpc(store: UiPrefsStore): void {
  ipcMain.handle(UI_IPC.GET, (): UiPrefs => store.get())

  ipcMain.handle(UI_IPC.SET, (_event, prefs: unknown): UiPrefs => {
    const theme = (prefs as Partial<UiPrefs> | null)?.theme
    if (!isThemeMode(theme)) throw new Error('无效的主题模式')
    const next = store.set({ theme })
    applyNativeTheme(next.theme)
    return next
  })

  // Synchronous bootstrap consumed by preload before first paint.
  ipcMain.on(UI_IPC.GET_SYNC, (event) => {
    const prefs = store.get()
    applyNativeTheme(prefs.theme)
    const boot: UiBootstrap = { theme: prefs.theme, resolved: resolveTheme() }
    event.returnValue = boot
  })
}