import {
  DIAGNOSTICS_RECENT_LIMIT,
  DIAGNOSTICS_SESSION_LIMIT,
  type DiagnosticsFailure,
  type DiagnosticsReport,
  type SessionInfo,
  type TurnRecord,
} from '@nioma/protocol'

export interface DiagnosticsDeps {
  appVersion: string
  platform: string
  arch: string
  electron: string
  node: string
  startedAt: number
  runtime: string
  /** 运行时进程内的资源；运行时不可用时省略。 */
  resources?: { backgroundJobsRunning: number; backgroundJobsTotal: number; shells: number }
  channels: number
  schedules: { total: number; enabled: number }
  sections: {
    store: { listAllSessions(): SessionInfo[] }
    log: { readTurns(sessionId: string, options?: { activeSession?: boolean }): TurnRecord[] }
  }
  /** 当前真正有 run 在跑的会话；它们的未结束轮次不能算作“已中断”。 */
  activeSessionIds?: string[]
  now?: () => number
}

/** `RUN_FAILED: 本轮运行失败（细节）` → `RUN_FAILED`。 */
const CODE_PATTERN = /\b([A-Z][A-Z0-9_]{2,}): /

/**
 * 失败轮次里稳定的错误码。
 *
 * 只读 `turn.text` 里由宿主写入的 `CODE:` 前缀；模型自由发挥的文字不参与统计，
 * 否则同一类故障会因为措辞不同被算成几十种。
 */
export function extractErrorCode(text: string): string | undefined {
  return CODE_PATTERN.exec(text)?.[1]
}

/**
 * 收集一份本地诊断摘要。
 *
 * 边界很硬：不读提示词、不读工具输出、不读文件内容、不读密钥，也不把路径带出
 * 去。扫描上限 50 个最新会话，避免“查诊断”本身变成一次全量读取。
 */
export function collectDiagnostics(deps: DiagnosticsDeps): DiagnosticsReport {
  const now = deps.now ?? Date.now
  const sessions = deps.sections.store.listAllSessions()
  const byRecent = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, DIAGNOSTICS_SESSION_LIMIT)

  const codes = new Map<string, { count: number; lastAt: number }>()
  const failures: DiagnosticsFailure[] = []
  const activeSessions = new Set(deps.activeSessionIds ?? [])

  for (const [index, session] of byRecent.entries()) {
    const label = `S-${index + 1}`
    let turns: TurnRecord[]
    try {
      turns = deps.sections.log.readTurns(session.id, {
        activeSession: activeSessions.has(session.id),
      })
    } catch {
      // 读不动的日志只影响统计精度，不影响“能导出诊断”这件事。
      continue
    }

    for (const turn of turns) {
      if (turn.status === 'done') continue
      const code = extractErrorCode(turn.text)
      if (code) {
        const entry = codes.get(code) ?? { count: 0, lastAt: 0 }
        entry.count += 1
        entry.lastAt = Math.max(entry.lastAt, turn.finishedAt)
        codes.set(code, entry)
      }
      failures.push({
        at: turn.finishedAt,
        status: turn.status,
        ...(code ? { code } : {}),
        sessionLabel: label,
      })
    }
  }

  return {
    generatedAt: now(),
    environment: {
      appVersion: deps.appVersion,
      platform: deps.platform,
      arch: deps.arch,
      electron: deps.electron,
      node: deps.node,
      uptimeMinutes: Math.max(0, Math.round((now() - deps.startedAt) / 60_000)),
    },
    counts: {
      sessions: sessions.length,
      agentSessions: sessions.filter((session) => session.mode === 'agent').length,
      chatSessions: sessions.filter((session) => session.mode === 'chat').length,
      runningSessions: sessions.filter((session) => session.status === 'running').length,
      channels: deps.channels,
      schedules: deps.schedules.total,
      enabledSchedules: deps.schedules.enabled,
    },
    runtime: deps.runtime,
    ...(deps.resources ? { resources: deps.resources } : {}),
    errorCodes: [...codes.entries()]
      .map(([code, value]) => ({ code, count: value.count, lastAt: value.lastAt }))
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt),
    recentFailures: failures
      .sort((a, b) => b.at - a.at)
      .slice(0, DIAGNOSTICS_RECENT_LIMIT),
  }
}

/** 摘要的 Markdown 形态：就是复制/导出的内容。 */
export function formatDiagnostics(report: DiagnosticsReport): string {
  const { environment, counts } = report
  const lines = [
    '# Nioma 诊断摘要',
    '',
    `- 生成时间：${new Date(report.generatedAt).toLocaleString('zh-CN')}`,
    `- 版本：${environment.appVersion}`,
    `- 平台：${environment.platform} / ${environment.arch}`,
    `- Electron / Node：${environment.electron} / ${environment.node}`,
    `- 本次运行：${environment.uptimeMinutes} 分钟`,
    `- 运行时状态：${report.runtime}`,
    '',
    '## 统计',
    '',
    `- 会话：${counts.sessions}（Agent ${counts.agentSessions} / Chat ${counts.chatSessions}，运行中 ${counts.runningSessions}）`,
    `- 模型渠道：${counts.channels}`,
    `- 定时任务：${counts.schedules}（启用 ${counts.enabledSchedules}）`,
    ...(report.resources
      ? [
          `- 后台作业：运行中 ${report.resources.backgroundJobsRunning} / 共 ${report.resources.backgroundJobsTotal}；持久 shell：${report.resources.shells}`,
        ]
      : []),
    '',
    '## 错误码',
    '',
  ]

  if (report.errorCodes.length === 0) {
    lines.push('未记录到带错误码的失败。')
  } else {
    for (const item of report.errorCodes) {
      lines.push(`- \`${item.code}\` × ${item.count} · 最近 ${new Date(item.lastAt).toLocaleString('zh-CN')}`)
    }
  }

  lines.push('', '## 最近失败', '')
  if (report.recentFailures.length === 0) {
    lines.push('没有失败或中断的轮次。')
  } else {
    const label = { failed: '失败', stopped: '已停止', interrupted: '已中断' } as const
    for (const item of report.recentFailures) {
      lines.push(
        `- ${new Date(item.at).toLocaleString('zh-CN')} · ${label[item.status]}` +
          `${item.code ? ` · \`${item.code}\`` : ''} · ${item.sessionLabel}`,
      )
    }
  }

  lines.push(
    '',
    '---',
    '',
    '> 这份摘要只含环境、计数与错误码：没有提示词、文件内容、命令参数或密钥。',
    '> 本地生成，不会上传。',
  )
  return lines.join('\n')
}
