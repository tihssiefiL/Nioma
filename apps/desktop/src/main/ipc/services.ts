/**
 * 「当前启动的服务」IPC：渲染层只能查询与停止归属明确的服务（由 Agent 会话或
 * 内置终端启动）；归属校验、信号发送都在主进程完成，渲染层拿不到路径/命令执行能力。
 *
 * 与终端 IPC 一样校验来源：只接受主窗口主框架，iframe 与页面预览一律拒绝。
 */
import {
  SERVICES_IPC,
  type ServiceStopInput,
  type ServiceStopResult,
  type ServicesSnapshot,
} from '@nioma/protocol'
import type { ServiceScanner } from '../services/service-registry'
import type { CoreIpcHandler, CoreIpcRouter } from '../core/ipc-router'

export type ServicesEventTrust = (event: unknown) => boolean

export function registerServicesIpc(
  scanner: ServiceScanner,
  router: CoreIpcRouter,
  isTrustedEvent: ServicesEventTrust,
): void {
  const handle = (channel: string, handler: (...args: any[]) => unknown): void => {
    router.handle(channel, handler as CoreIpcHandler)
  }
  handle(SERVICES_IPC.LIST, (event): ServicesSnapshot => {
    if (!isTrustedEvent(event)) throw new Error('无权调用服务列表接口')
    return scanner.list(true)
  })
  handle(SERVICES_IPC.STOP, async (event, input: ServiceStopInput): Promise<ServiceStopResult> => {
    if (!isTrustedEvent(event)) throw new Error('无权停止服务')
    return scanner.stop(input)
  })
}
