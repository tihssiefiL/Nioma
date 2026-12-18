/**
 * 「当前启动的服务」协议：底部状态栏读本机端口占用与归属。
 *
 * 主进程只统计**自己启动的**进程组（`ProcessRegistry` 登记）里正在监听的端口，
 * 与用户机上其他程序的端口无关：归属不明一律不展示，避免噪声与越权观感。
 */

export const SERVICES_IPC = {
  /** 扫描一次本机监听端口并附带归属，返回 ServicesSnapshot。 */
  LIST: 'services:list',
} as const

export type ServicesIpcChannel = (typeof SERVICES_IPC)[keyof typeof SERVICES_IPC]

/** 一个正在监听端口的服务：同一进程的多个端口合并为一条。 */
export interface ListeningService {
  /** 稳定键：`${pid}:${ports.join(',')}`，仅用于渲染 key 与去重。 */
  id: string
  /** 监听端口（升序、去重）。 */
  ports: number[]
  /** 监听地址（`*` / `127.0.0.1` / `[::]` 等），用于展示。 */
  address: string
  /** 进程名（例如 `node`、`python3`）。 */
  command: string
  pid: number
  /** 归属来源。 */
  owner:
    | { kind: 'session'; sessionId: string; title: string; label: string }
    | { kind: 'terminal'; terminalId: string; name: string; projectId: string; projectName: string }
    | { kind: 'nioma'; label: string }
  /** 首次发现该服务的时间戳（本地毫秒）。 */
  firstSeenAt: number
}

export interface ServicesSnapshot {
  services: ListeningService[]
  /** 本轮扫描是否不完整（例如系统端口扫描命令不可用），界面据此给出说明。 */
  partial: boolean
  /** 扫描结束时间戳（毫秒），界面可显示「扫描于 hh:mm」。 */
  scannedAt: number
}

/** 空快照：扫描不可用或没有服务时的稳定形状。 */
export function emptyServicesSnapshot(partial: boolean, scannedAt: number): ServicesSnapshot {
  return { services: [], partial, scannedAt }
}
