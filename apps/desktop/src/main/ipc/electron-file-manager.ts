import { shell } from 'electron'
import { openInFileManager as openPure } from '../services/file-manager'
import type { PlatformOpener } from '../core/platform'

/** H0：Electron shell 适配的 openInFileManager 包装。 */
export async function openInFileManager(absolute: string): Promise<void> {
  return openPure(absolute, {
    openPath: (path) => shell.openPath(path),
    showItemInFolder: (path) => shell.showItemInFolder(path),
  })
}

export type { PlatformOpener }
