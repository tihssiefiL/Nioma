import { clipboard, ipcMain } from 'electron'
import { CLIPBOARD_IPC } from '@nioma/protocol'

/** OS-level clipboard write from the main process: no renderer permission
 *  prompts, works the same in dev (http) and packaged (file://) builds. */
export function registerClipboardIpc(): void {
  ipcMain.handle(CLIPBOARD_IPC.WRITE, (_event, text: unknown) => {
    if (typeof text !== 'string') {
      throw new Error('CLIPBOARD_TEXT_INVALID: 复制内容必须是字符串')
    }
    clipboard.writeText(text)
  })
}