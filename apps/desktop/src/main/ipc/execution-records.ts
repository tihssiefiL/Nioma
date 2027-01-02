import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENT_IPC,
  isTimelineRequestView,
  type ExecutionRecordExportOptions,
  type ExecutionRecordSettings,
  type TimelineRequestView,
} from '@nioma/protocol'
import type { ProjectSessionStore } from '../services/project-session-store'
import type { ExecutionRecordService } from '../services/execution-record-service'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs } from '../core/platform'

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function parseExportOptions(value: unknown): ExecutionRecordExportOptions {
  const record = asRecord(value) ?? {}
  return {
    format: record.format === 'json' ? 'json' : 'markdown',
    includeDetails: record.includeDetails === true,
  }
}

/**
 * 执行记录 IPC。
 *
 * 只注册在桌面主进程的本地 ipcMain 上，并要求调用方是主窗口主框架；不接受
 * 远程控制/外部接管接口的调用，也不提供上传、同步或远程暴露能力。
 */
export function registerExecutionRecordIpc(
  service: ExecutionRecordService,
  store: ProjectSessionStore,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  documentsDir: string,
): void {
  router.handle(AGENT_IPC.EXECUTION_TIMELINE, async (event, raw: unknown) => {
    const ev = event as { senderFrame?: unknown; sender?: { mainFrame?: unknown } } | null
    if (!ev?.sender || ev.senderFrame !== ev.sender.mainFrame) return null
    const input = asRecord(raw)
    if (!input) return null
    const action = input.action
    switch (action) {
      case 'snapshot': {
        const sessionId = optionalString(input.sessionId)
        if (!sessionId) return null
        const runId = optionalString(input.runId)
        const eventOffset =
          typeof input.eventOffset === 'number' && Number.isFinite(input.eventOffset)
            ? Math.max(0, Math.floor(input.eventOffset))
            : 0
        const eventLimit =
          typeof input.eventLimit === 'number' && Number.isFinite(input.eventLimit)
            ? Math.max(1, Math.min(1000, Math.floor(input.eventLimit)))
            : 400
        return service.getSnapshot({ sessionId, ...(runId ? { runId } : {}), eventOffset, eventLimit })
      }
      case 'status': {
        const sessionId = optionalString(input.sessionId)
        const runId = optionalString(input.runId)
        if (!sessionId || !runId) return null
        return service.getStatus(sessionId, runId)
      }
      case 'event': {
        const sessionId = optionalString(input.sessionId)
        const runId = optionalString(input.runId)
        const eventId = optionalString(input.eventId)
        if (!sessionId || !runId || !eventId) return null
        return service.getEventDetail({ sessionId, runId, eventId })
      }
      case 'request': {
        const sessionId = optionalString(input.sessionId)
        const runId = optionalString(input.runId)
        const requestId = input.requestId
        const view = input.view
        if (
          !sessionId ||
          !runId ||
          typeof requestId !== 'number' ||
          !Number.isSafeInteger(requestId) ||
          requestId < 1
        ) {
          return null
        }
        if (view !== undefined && !isTimelineRequestView(view)) return null
        return service.getRequestDetail({
          sessionId,
          runId,
          requestId,
          ...(view !== undefined ? { view: view as TimelineRequestView } : {}),
        })
      }
      case 'diff': {
        const sessionId = optionalString(input.sessionId)
        const runId = optionalString(input.runId)
        const fromRequestId = input.fromRequestId
        const toRequestId = input.toRequestId
        if (
          !sessionId ||
          !runId ||
          typeof fromRequestId !== 'number' ||
          !Number.isSafeInteger(fromRequestId) ||
          typeof toRequestId !== 'number' ||
          !Number.isSafeInteger(toRequestId)
        ) {
          return null
        }
        return service.getDiff({ sessionId, runId, fromRequestId, toRequestId })
      }
      case 'list': {
        const query = asRecord(input.query) ?? {}
        const sessionId = optionalString(query.sessionId)
        const projectId = optionalString(query.projectId)
        if (sessionId && !store.getSession(sessionId)) {
          return { items: [], total: 0, offset: 0, limit: 50, hasMore: false }
        }
        return service.list({
          ...(sessionId ? { sessionId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(typeof query.offset === 'number' && Number.isFinite(query.offset)
            ? { offset: query.offset }
            : {}),
          ...(typeof query.limit === 'number' && Number.isFinite(query.limit)
            ? { limit: query.limit }
            : {}),
        })
      }
      case 'settings':
        return service.getSettings()
      case 'set-settings': {
        const patch = asRecord(input.input)
        if (!patch) return null
        const settingsPatch = asRecord(patch.settings) ?? {}
        return service.setSettings(
          settingsPatch as Partial<ExecutionRecordSettings>,
          patch.purgeBodies === true,
        )
      }
      case 'stats':
        return service.getStats()
      case 'cleanup':
        return service.cleanupExpired()
      case 'clear-bodies':
        return service.clearBodies()
      case 'clear-all':
        return service.clearAll()
      case 'delete-run': {
        const sessionId = optionalString(input.sessionId)
        const runId = optionalString(input.runId)
        if (!sessionId || !runId) return false
        return service.deleteRun(sessionId, runId)
      }
      case 'export': {
        const sessionId = optionalString(input.sessionId)
        const runId = optionalString(input.runId)
        if (!sessionId || !runId) return null
        return service.exportReport(sessionId, runId, parseExportOptions(input.options))
      }
      case 'save-export': {
        const sessionId = optionalString(input.sessionId)
        const runId = optionalString(input.runId)
        if (!sessionId || !runId) return { saved: false }
        const options = parseExportOptions(input.options)
        const report = await service.exportReport(sessionId, runId, options)
        const { canceled, filePath } = await dialogs.showSaveDialog({
          title: '导出执行记录',
          defaultPath: join(documentsDir, report.filename),
          filters:
            options.format === 'json'
              ? [{ name: 'JSON', extensions: ['json'] }]
              : [{ name: 'Markdown', extensions: ['md'] }],
        })
        if (canceled || !filePath) return { saved: false }
        writeFileSync(filePath, report.content, 'utf8')
        return { saved: true, path: filePath }
      }
      default:
        return null
    }
  })
}
