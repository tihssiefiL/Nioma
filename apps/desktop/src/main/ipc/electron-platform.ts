import { clipboard, dialog, shell } from 'electron'
import type { PlatformClipboard, PlatformDialogs, PlatformOpener } from '../core/platform'

/** H0：Electron 平台系统打开/回收站能力适配器。 */
export function createElectronOpener(): PlatformOpener {
  return {
    openPath: (path) => shell.openPath(path),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    openExternal: (url) => shell.openExternal(url),
    trashItem: (path) => shell.trashItem(path),
  }
}

/** H0：Electron 剪贴板能力适配器。 */
export function createElectronClipboard(): PlatformClipboard {
  return {
    writeText: (text) => clipboard.writeText(text),
    readText: () => clipboard.readText(),
  }
}

/** H0：Electron 文件对话框能力适配器。 */
export function createElectronDialogs(): PlatformDialogs {
  return {
    showOpenDialog: (options) => dialog.showOpenDialog(options as Electron.OpenDialogOptions),
    showSaveDialog: (options) => dialog.showSaveDialog(options as Electron.SaveDialogOptions),
  }
}
