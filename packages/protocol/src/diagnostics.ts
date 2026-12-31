/**
 * 本地诊断摘要。
 *
 * 只回答“哪里在坏、坏了几次、什么环境”，不回答“用户说了什么”：
 * 摘要里刻意没有提示词、文件正文、命令参数、密钥与路径，导出前也无需再做脱敏。
 */
export interface DiagnosticsErrorCode {
  /** `RUN_FAILED`、`TOOL_TIMEOUT` 这类稳定错误码。 */
  code: string
  count: number
  lastAt: number
}

export interface DiagnosticsFailure {
  at: number
  status: 'failed' | 'stopped' | 'interrupted'
  /** 从失败文案里提取的错误码；提取不到就没有。 */
  code?: string
  /** 报告内的匿名会话编号（如 S-1），不含标题或提示词原文。 */
  sessionLabel: string
}

export interface DiagnosticsReport {
  generatedAt: number
  environment: {
    appVersion: string
    platform: string
    arch: string
    electron: string
    node: string
    uptimeMinutes: number
  }
  counts: {
    sessions: number
    agentSessions: number
    chatSessions: number
    runningSessions: number
    channels: number
    schedules: number
    enabledSchedules: number
  }
  runtime: string
  /**
   * 运行时进程内的资源。取不到时整块省略（例如运行时未启动），
   * 而不是写 0 —— “不知道”和“没有”是两件事。
   */
  resources?: {
    backgroundJobsRunning: number
    backgroundJobsTotal: number
    shells: number
  }
  errorCodes: DiagnosticsErrorCode[]
  recentFailures: DiagnosticsFailure[]
}

// 仅供本地设置页使用，路径和变量不进入诊断摘要。
export interface EnvironmentReport {
  tools: Array<{ command: string; path: string | null; version: string | null }>
  variables: Array<{ name: string; value: string | null }>
}

export interface TerminalLogEntry {
  ts: number
  source: 'terminal' | 'bash' | 'shell_run' | 'resolver'
  shell?: string
  code: string
  description: string
  exitCode?: number | null
  reference?: string
}

export interface TerminalLogSnapshot {
  entries: TerminalLogEntry[]
  truncated: boolean
  skipped: number
}

export const DIAGNOSTICS_IPC = {
  RESOURCES: 'diagnostics:resources',
  EXPORT_RESOURCES: 'diagnostics:export-resources',
  /** 调用窗口渲染进程自上次采样以来的 CPU 百分比，首次结果仅作基线。 */
  RENDERER_CPU: 'diagnostics:renderer-cpu',
  LOGS: 'diagnostics:logs',
  OPEN_LOGS: 'diagnostics:open-logs',
  EXPORT_LOGS: 'diagnostics:export-logs',
  ENVIRONMENT: 'diagnostics:environment',
  /** 取一份摘要（界面预览用）。 */
  GET: 'diagnostics:get',
  /** 复制到剪贴板。 */
  COPY: 'diagnostics:copy',
  /** 导出为 Markdown，走系统保存对话框。 */
  EXPORT: 'diagnostics:export',
} as const

/** 最近失败保留条数。 */
export const DIAGNOSTICS_RECENT_LIMIT = 10

/** 检查更新。只判断「有没有新版」并把用户带到 Release 页，不下载不安装。 */
export interface UpdateCheckResult {
  /** `available`：有新版；`up-to-date`：已是最新；`no-release`：仓库还没有正式发布。 */
  status: 'available' | 'up-to-date' | 'no-release'
  currentVersion: string
  /** 仅 `available` / `up-to-date` 时有值；来自 tag，去掉前缀 `v`。 */
  latestVersion?: string
  /** 仅发现新版时提供 GitHub Release 的 Markdown 正文。 */
  releaseNotes?: string
  /** Release 页地址：跳转用；`no-release` 时退回 releases 列表页。 */
  releasesUrl: string
  /** 有新版且 assets 里找到了本机平台的安装包时才有；找不到就退回打开 Release 页。 */
  installer?: UpdateInstallerAsset
}

export const RELEASES_URL = {
  /** GitHub latest release API；公开仓库免认证。 */
  latest: 'https://api.github.com/repos/tihssiefiL/Nioma/releases/latest',
  /** Releases 列表页。 */
  page: 'https://github.com/tihssiefiL/Nioma/releases',
  /** 仓库首页。 */
  repo: 'https://github.com/tihssiefiL/Nioma',
  /** 反馈 Issues 页。 */
  issues: 'https://github.com/tihssiefiL/Nioma/issues',
} as const

/** 手机端 App（Nioma-Remote）GitHub 仓库地址：在「设置 → 远程连接」展示与打开。 */
export const MOBILE_APP_URL = 'https://github.com/tihssiefiL/Nioma-Remote'

/** latest release 里与本机平台匹配的安装包。 */
export interface UpdateInstallerAsset {
  /** 资产文件名，如 `Nioma-0.1.0-arm64.dmg`。 */
  name: string
  /** 浏览器下载地址（GitHub asset 的 browser_download_url）。 */
  url: string
  /** 文件大小（字节）；下载进度按它算百分比。 */
  size: number
}

/** 下载推送。进度按字节计，完成时带落盘路径。 */
export interface UpdateDownloadPush {
  /** `progress`：传输中；`done`：已写入 Downloads；`failed`：失败并带原因。 */
  type: 'progress' | 'done' | 'failed'
  /** 本轮下载的会话标识；每次 START 新建，防串台。 */
  downloadId: string
  received: number
  total: number
  /** 仅 done：文件绝对路径。 */
  path?: string
  /** 仅 failed：给用户看的原因。 */
  reason?: string
}

export const UPDATE_IPC = {
  /** 检查一次更新（结果不缓存，点一次查一次）。 */
  CHECK: 'update:check',
  /** 用系统浏览器打开一个 https 链接（Release 页 / 仓库 / Issues）。 */
  OPEN: 'update:open',
  /** 下载本机平台对应的安装包到 ~/Downloads；返回 downloadId。 */
  DOWNLOAD: 'update:download',
  /** 下载进度推送（progress / done / failed）。 */
  PUSH: 'update:push',
  /** 在系统文件管理器里定位一个 Downloads 内的文件（下载完成后用）。 */
  REVEAL: 'update:reveal',
  /** 在系统文件管理器里打开 Downloads 目录本身（下载完成后用）。 */
  OPEN_DOWNLOADS: 'update:open-downloads',
} as const
/** 扫描会话数上限：诊断不该变成一次全量历史读取。 */
export const DIAGNOSTICS_SESSION_LIMIT = 50

export type ResourceGroup = 'total' | 'main' | 'renderer' | 'agent'
export type ResourceValues = Record<ResourceGroup, number>
export interface ResourcePoint {
  ts: number
  boot: number
  memory: ResourceValues // KiB，Electron 工作集
  cpu: ResourceValues // %
}
export interface ResourceMarker {
  ts: number
  event: 'start' | 'run.started' | 'run.finished' | 'window.unresponsive' | 'window.responsive' | 'renderer.gone'
}
export interface ResourceHistory {
  points: ResourcePoint[]
  markers: ResourceMarker[]
  persistent: boolean
  uptime: number
}
