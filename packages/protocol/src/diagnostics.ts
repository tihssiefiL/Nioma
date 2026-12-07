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
  /** 会话标题，用来定位“哪一段对话出事”，不含内容。 */
  sessionTitle: string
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

export const DIAGNOSTICS_IPC = {
  /** 取一份摘要（界面预览用）。 */
  GET: 'diagnostics:get',
  /** 复制到剪贴板。 */
  COPY: 'diagnostics:copy',
  /** 导出为 Markdown，走系统保存对话框。 */
  EXPORT: 'diagnostics:export',
} as const

/** 最近失败保留条数。 */
export const DIAGNOSTICS_RECENT_LIMIT = 10
/** 扫描会话数上限：诊断不该变成一次全量历史读取。 */
export const DIAGNOSTICS_SESSION_LIMIT = 50
