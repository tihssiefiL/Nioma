import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isThemeMode, type UiPrefs } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

const DEFAULT_PREFS: UiPrefs = { theme: 'dark' }

/**
 * Local UI preferences (currently just the theme). Pure file storage, no
 * electron imports, so it is unit-testable and usable before app.whenReady.
 */
export class UiPrefsStore {
  private readonly storePath: string

  constructor(storePath: string = join(getConfigDir(), 'ui.json')) {
    this.storePath = storePath
  }

  get(): UiPrefs {
    if (!existsSync(this.storePath)) return { ...DEFAULT_PREFS }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_PREFS }
      const theme = (parsed as Partial<UiPrefs>).theme
      return { theme: isThemeMode(theme) ? theme : DEFAULT_PREFS.theme }
    } catch {
      return { ...DEFAULT_PREFS }
    }
  }

  set(prefs: UiPrefs): UiPrefs {
    if (!isThemeMode(prefs.theme)) throw new Error('无效的主题模式')
    const next: UiPrefs = { theme: prefs.theme }
    writeJsonFileAtomic(this.storePath, next)
    return next
  }
}