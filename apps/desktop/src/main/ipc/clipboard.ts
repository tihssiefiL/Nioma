import { CLIPBOARD_IPC } from '@nioma/protocol'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformClipboard } from '../core/platform'

/** OS-level clipboard write from the main process: no renderer permission
 *  prompts, works the same in dev (http) and packaged (file://) builds. */
export function registerClipboardIpc(router: CoreIpcRouter, clipboard: PlatformClipboard): void {
  router.handle(CLIPBOARD_IPC.WRITE, (_event, text: unknown) => {
    if (typeof text !== 'string') {
      throw new Error('CLIPBOARD_TEXT_INVALID: 复制内容必须是字符串')
    }
    clipboard.writeText(text)
  })

  // 终端粘贴统一取纯文本：经主进程读剪贴板，不依赖渲染层权限提示。
  router.handle(CLIPBOARD_IPC.READ, () => clipboard.readText())
}
