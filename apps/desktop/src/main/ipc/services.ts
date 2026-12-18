/**
 * 「当前启动的服务」IPC：渲染层只能查询与停止归属明确的服务（由 Agent 会话或
 * 内置终端启动）；归属校验、信号发送都在主进程完成，渲染层拿不到路径/命令执行能力。
 *
 * 与终端 IPC 一样校验来源：只接受主窗口主框架，iframe 与页面预览一律拒绝。
 */
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  SERVICES_IPC,
  type ServiceStopInput,
  type ServiceStopResult,
  type ServicesSnapshot,
} from '@nioma/protocol'
import type { ServiceScanner } from '../services/service-registry'

function isTrustedEvent(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame
  if (!frame || frame.parent !== null) return false
  if (!BrowserWindow.fromWebContents(event.sender)) return false
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const url = frame.url
  return devUrl ? url.startsWith(devUrl) : url.startsWith('file://')
}

export function registerServicesIpc(scanner: ServiceScanner): void {
  ipcMain.handle(SERVICES_IPC.LIST, (event): ServicesSnapshot => {
    if (!isTrustedEvent(event)) throw new Error('无权调用服务列表接口')
    return scanner.list(true)
  })
  ipcMain.handle(SERVICES_IPC.STOP, async (event, input: ServiceStopInput): Promise<ServiceStopResult> => {
    if (!isTrustedEvent(event)) throw new Error('无权停止服务')
    return scanner.stop(input)
  })
}
