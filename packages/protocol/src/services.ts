/**
 * 「当前启动的服务」协议：底部状态栏展示由 Agent 会话或内置终端启动、
 * 正在监听端口的服务，并支持停止。
 *
 * 归属来源有三类：Agent 会话登记的进程组、内置终端进程树里的进程，以及
 * 其余外部程序（Ghostty / WebStorm 等手动启动的 dev server）。外部服务
 * 只展示、不可停止；Nioma 自身（Electron 主进程 / 工具进程 / 外部接管 MCP）
 * 的端口仍不展示。
 */

export const SERVICES_IPC = {
  /** 扫描一次本机监听端口并附带归属，返回 ServicesSnapshot。 */
  LIST: 'services:list',
  /** 停止一个归属明确的服务（按 pid 定位，主进程重新校验归属后发送信号）。 */
  STOP: 'services:stop',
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
  /** 进程名（例如 `node`、`java`、`python3`）。 */
  command: string
  /** 识别出的服务类型：`Vite` / `Next.js` / `Spring Boot` / `Node` / `Java` 等。 */
  kind: string
  /** 从完整命令中提取的版本或入口文件名，以及直接父进程。 */
  entry?: string
  parent?: string
  /** 完整命令行（主进程已截断），用于区分同名进程与悬停说明。 */
  commandLine: string
  pid: number
  /** 归属来源：Agent 会话，或用户在内置终端里启动的进程。 */
  owner:
    | { kind: 'session'; sessionId: string; title: string; label: string }
    | { kind: 'terminal'; terminalId: string; name: string; projectId: string; projectName: string }
    | { kind: 'external'; /** 来源应用名（如 `ghostty` / `webstorm`）；识别不了为空。 */ app: string }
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

export interface ServiceStopInput {
  /** 要停止的服务的主监听进程号（来自上一次 LIST 结果）。 */
  pid: number
}

export interface ServiceStopResult {
  pid: number
  /** 是否已确认相关进程全部退出；false 表示已发出 KILL 但仍未确认退出。 */
  stopped: boolean
}

/** 空快照：扫描不可用或没有服务时的稳定形状。 */
export function emptyServicesSnapshot(partial: boolean, scannedAt: number): ServicesSnapshot {
  return { services: [], partial, scannedAt }
}
