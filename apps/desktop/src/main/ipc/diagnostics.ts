import { mkdir, writeFile } from 'node:fs/promises'
import { readTerminalLogs, terminalLogDir } from '../services/terminal-log'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { DIAGNOSTICS_IPC, type DiagnosticsReport } from '@nioma/protocol'
import { recordRendererStats } from '../services/renderer-stats'
import { checkEnvironment } from '../services/environment-check'
import { formatDiagnostics } from '../services/diagnostics'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformClipboard, PlatformDialogs, PlatformOpener } from '../core/platform'

export interface DiagnosticsIpcDeps {
  version: string
  documentsDir: string
  dialogs: PlatformDialogs
  clipboard: PlatformClipboard
  opener: Pick<PlatformOpener, 'openPath'>
  cpuPercentForPid: (pid: number) => number | null
}

/**
 * 诊断导出。
 *
 * 三个动作共用同一份摘要：预览、复制、导出看到的必须是同一段文字，否则用户
 * 粘贴给别人的内容和界面上看到的不一致。
 */
export function registerDiagnosticsIpc(
  build: () => Promise<DiagnosticsReport>,
  router: CoreIpcRouter,
  deps: DiagnosticsIpcDeps,
): void {
  // 单窗口中导出上次预览的快照，避免刷新前新增的日志混入。
  let preview: Awaited<ReturnType<typeof readTerminalLogs>> | undefined
  router.handle(DIAGNOSTICS_IPC.LOGS, async () => {
    preview = await readTerminalLogs()
    return preview
  })
  router.handle(DIAGNOSTICS_IPC.OPEN_LOGS, async () => {
    const dir = terminalLogDir()
    await mkdir(dir, { recursive: true })
    const error = await deps.opener.openPath(dir)
    if (error) throw new Error('无法打开日志目录')
  })
  router.handle(DIAGNOSTICS_IPC.EXPORT_LOGS, async (_, code: unknown) => {
    if (!preview || typeof code !== 'string') throw new Error('请先刷新日志')
    const entries = preview.entries.filter(entry => !code || entry.code === code)
    if (!entries.length) throw new Error('没有可导出的记录')
    const now = new Date()
    const report = {
      generatedAt: now.toISOString(), appVersion: deps.version, platform: process.platform,
      arch: process.arch, electron: process.versions.electron, node: process.versions.node,
      truncated: preview.truncated, skipped: preview.skipped, entries,
    }
    const { canceled, filePath } = await deps.dialogs.showSaveDialog({
      title: '导出脱敏诊断包',
      defaultPath: join(deps.documentsDir, `nioma-terminal-${now.toISOString().slice(0, 10)}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    })
    if (canceled || !filePath) return false
    await writeFile(filePath, JSON.stringify(report, null, 2), { mode: 0o600 })
    return true
  })

  let pending: ReturnType<typeof checkEnvironment> | undefined
  router.handle(DIAGNOSTICS_IPC.ENVIRONMENT, () => {
    pending ??= checkEnvironment().finally(() => { pending = undefined })
    return pending
  })
  router.handle(DIAGNOSTICS_IPC.RENDERER_CPU, (event): number | null => {
    const sender = (event as { sender?: { getOSProcessId?: () => number } } | null)?.sender
    const pid = sender?.getOSProcessId?.()
    if (typeof pid !== 'number') return null
    return deps.cpuPercentForPid(pid)
  })
  router.handle(DIAGNOSTICS_IPC.RENDERER_STATS, (_event, stats: unknown): boolean =>
    recordRendererStats(stats),
  )
  router.handle(DIAGNOSTICS_IPC.GET, () => build())

  router.handle(DIAGNOSTICS_IPC.COPY, async (): Promise<boolean> => {
    deps.clipboard.writeText(formatDiagnostics(await build()))
    return true
  })

  router.handle(DIAGNOSTICS_IPC.EXPORT_SNAPSHOT, async (): Promise<{ saved: boolean; path?: string }> => {
    const report = await build()
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const { canceled, filePath } = await deps.dialogs.showSaveDialog({
      title: '导出诊断快照 JSON',
      defaultPath: join(deps.documentsDir, `nioma-diagnostics-${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    })
    if (canceled || !filePath) return { saved: false }
    writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    return { saved: true, path: filePath }
  })

  router.handle(DIAGNOSTICS_IPC.EXPORT, async (): Promise<{ saved: boolean; path?: string }> => {
    const content = formatDiagnostics(await build())
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const { canceled, filePath } = await deps.dialogs.showSaveDialog({
      title: '导出诊断摘要',
      defaultPath: join(deps.documentsDir, `nioma-diagnostics-${stamp}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    if (canceled || !filePath) return { saved: false }
    writeFileSync(filePath, content, 'utf8')
    return { saved: true, path: filePath }
  })
}
