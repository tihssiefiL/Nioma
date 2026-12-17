/**
 * 终端 IPC 注册：把 `window.nioma.terminal` 的方法接到主进程的 TerminalService。
 *
 * 每个调用都先核对来源：只接受主窗口主框架、实际加载的可信入口，iframe、
 * 页面预览与其他窗口一律拒绝。渲染层永远拿不到绝对路径或 spawn 能力。
 */
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import type { WebContents } from 'electron'
import { TERMINAL_IPC, type TerminalConfirmReply } from '@nioma/protocol'
import type { TerminalService } from '../services/terminal-service'
import type { TerminalCloseCoordinator } from '../services/terminal-close-coordinator'

function isTrustedUrl(url: string): boolean {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  // 开发态匹配本次 Vite URL；其余情况（smoke 直接加载 out/renderer、打包后）只接受打包入口。
  if (devUrl) return url.startsWith(devUrl)
  return url.startsWith('file://')
}

function isTrustedEventUrl(url: string): boolean {
  return isTrustedUrl(url)
}

/** 校验调用方并返回 webContents.id 作为所有权标识。 */
function assertTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): number {
  const sender = event.sender
  const frame = event.senderFrame
  if (!frame || frame.parent !== null) throw new Error('无权调用终端接口')
  if (!BrowserWindow.fromWebContents(sender)) throw new Error('无权调用终端接口')
  if (!isTrustedUrl(frame.url)) throw new Error('无权调用终端接口')
  return sender.id
}

export function registerTerminalIpc(
  service: TerminalService,
  coordinator?: TerminalCloseCoordinator,
  onFocusChange?: (focused: boolean, sender: WebContents) => void,
): void {
  const hooked = new Set<number>()

  /**
   * 页面首次调用时挂上释放钩子：页面销毁或整页导航后不再保留终端归属，
   * 同时让待定确认失效（页面失效不按同意处理）。
   */
  function ensureOwnerHooks(sender: WebContents): void {
    if (hooked.has(sender.id)) return
    hooked.add(sender.id)
    sender.once('destroyed', () => {
      hooked.delete(sender.id)
      coordinator?.cancelPending()
      service.releaseOwner(sender.id)
    })
    sender.once('render-process-gone', () => {
      coordinator?.cancelPending()
      service.releaseOwner(sender.id)
    })
    sender.on('did-navigate', () => {
      coordinator?.cancelPending()
      onFocusChange?.(false, sender)
      service.releaseOwner(sender.id)
    })
  }

  ipcMain.handle(TERMINAL_IPC.PROFILES, (event) => {
    assertTrustedSender(event)
    return service.profiles()
  })

  ipcMain.handle(TERMINAL_IPC.LIST, (event, projectId: unknown) => {
    const ownerId = assertTrustedSender(event)
    return service.list(ownerId, projectId)
  })

  ipcMain.handle(TERMINAL_IPC.CREATE, (event, input: unknown) => {
    const ownerId = assertTrustedSender(event)
    ensureOwnerHooks(event.sender)
    return service.create(ownerId, input)
  })

  ipcMain.handle(TERMINAL_IPC.START, (event, input: unknown) => {
    const ownerId = assertTrustedSender(event)
    ensureOwnerHooks(event.sender)
    return service.start(ownerId, input)
  })

  ipcMain.handle(TERMINAL_IPC.WRITE, (event, id: unknown, data: unknown) => {
    const ownerId = assertTrustedSender(event)
    return service.write(ownerId, id, data)
  })

  // 调整尺寸与确认是高频单向消息：非法来源直接忽略，不抛错打扰调用方。
  ipcMain.on(TERMINAL_IPC.RESIZE, (event, id: unknown, cols: unknown, rows: unknown) => {
    try {
      const ownerId = assertTrustedSender(event)
      service.resize(ownerId, id, cols, rows)
    } catch {
      // 不可信来源或非法参数：忽略。
    }
  })

  ipcMain.on(TERMINAL_IPC.ACK, (event, id: unknown, seq: unknown) => {
    try {
      const ownerId = assertTrustedSender(event)
      service.ack(ownerId, id, seq)
    } catch {
      // 不可信来源或非法参数：忽略。
    }
  })

  ipcMain.handle(TERMINAL_IPC.CLOSE, (event, id: unknown) => {
    const ownerId = assertTrustedSender(event)
    return service.close(ownerId, id)
  })

  // 焦点归属：终端输入区获得焦点时让菜单加速键让位（避免 Cmd+F / Ctrl+W 等被菜单抢走）。
  ipcMain.on(TERMINAL_IPC.FOCUS, (event, focused: unknown) => {
    try {
      const sender = event.sender
      const frame = event.senderFrame
      if (!frame || frame.parent !== null) return
      if (!isTrustedEventUrl(frame.url)) return
      onFocusChange?.(focused === true, sender)
    } catch {
      // 不可信来源：忽略。
    }
  })

  // 定向确认的答复：渲染层只返回决定，目标集合由主进程持有。
  ipcMain.handle(TERMINAL_IPC.CONFIRM_REPLY, (event, reply: unknown) => {
    assertTrustedSender(event)
    if (typeof reply !== 'object' || reply === null) return false
    const record = reply as Partial<TerminalConfirmReply>
    if (typeof record.requestId !== 'string' || typeof record.confirmed !== 'boolean') return false
    return coordinator?.reply({ requestId: record.requestId, confirmed: record.confirmed }) === true
  })
}
