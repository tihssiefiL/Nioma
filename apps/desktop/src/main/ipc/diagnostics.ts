import { app, clipboard, dialog, ipcMain } from 'electron'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { DIAGNOSTICS_IPC, type DiagnosticsReport } from '@nioma/protocol'
import { formatDiagnostics } from '../services/diagnostics'

/**
 * 诊断导出。
 *
 * 三个动作共用同一份摘要：预览、复制、导出看到的必须是同一段文字，否则用户
 * 粘贴给别人的内容和界面上看到的不一致。
 */
export function registerDiagnosticsIpc(build: () => Promise<DiagnosticsReport>): void {
  ipcMain.handle(DIAGNOSTICS_IPC.GET, () => build())

  ipcMain.handle(DIAGNOSTICS_IPC.COPY, async (): Promise<boolean> => {
    clipboard.writeText(formatDiagnostics(await build()))
    return true
  })

  ipcMain.handle(DIAGNOSTICS_IPC.EXPORT, async (): Promise<{ saved: boolean; path?: string }> => {
    const content = formatDiagnostics(await build())
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出诊断摘要',
      defaultPath: join(app.getPath('documents'), `nioma-diagnostics-${stamp}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    if (canceled || !filePath) return { saved: false }
    writeFileSync(filePath, content, 'utf8')
    return { saved: true, path: filePath }
  })
}
