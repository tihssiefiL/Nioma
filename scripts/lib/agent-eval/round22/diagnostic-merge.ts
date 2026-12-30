/**
 * 请求诊断与真实工具步骤的统一关联（第二十三轮第一阶段）。
 *
 * 代理侧只能看到响应里的 tool_call 名称，工具是否真正成功要等运行时步骤落盘；
 * 这里用「同一次请求内按名称顺序匹配、每个步骤只消费一次」把 success/时长/退出码/
 * 失败证据补齐。保留同名并行调用的每一次调用（不再去重），无法匹配时保持 UNKNOWN。
 */
import { buildToolExecutionDiagnostic } from './tool-failure-evidence'
import type { RequestDiagnostic, RequestToolExecutionDiagnostic } from './types'

export interface DiagnosticToolStep {
  name: string
  status?: string
  durationMs?: number
  input?: unknown
  output?: string
  execution?: {
    exitCode?: number | null
    timedOut?: boolean
    cancelled?: boolean
    terminationSignal?: string | null
  }
}

function successFromStatus(status: string | undefined): boolean | 'UNKNOWN' {
  if (status === 'error' || status === 'failed') return false
  if (status === 'ok' || status === 'completed' || status === 'success') return true
  return 'UNKNOWN'
}

export function mergeRequestDiagnosticsWithSteps(
  diagnostics: readonly RequestDiagnostic[],
  steps: readonly DiagnosticToolStep[],
): RequestDiagnostic[] {
  const pool = steps.map((step, index) => ({ step, index, used: false }))
  return diagnostics.map((diagnostic) => {
    if (!diagnostic.toolCallNames || diagnostic.toolCallNames.length === 0) return diagnostic
    const executions: RequestToolExecutionDiagnostic[] = diagnostic.toolCallNames.map((name) => {
      const match = pool.find((item) => !item.used && item.step.name === name)
      if (!match) return { name, success: 'UNKNOWN', durationMs: null }
      match.used = true
      return buildToolExecutionDiagnostic({
        name,
        success: successFromStatus(match.step.status),
        durationMs: match.step.durationMs ?? null,
        ...(match.step.status ? { status: match.step.status } : {}),
        ...(match.step.input !== undefined ? { input: match.step.input } : {}),
        ...(match.step.output !== undefined ? { output: match.step.output } : {}),
        ...(match.step.execution ? { execution: match.step.execution } : {}),
      })
    })
    return { ...diagnostic, toolExecutions: executions }
  })
}

export interface DiagnosticJsonlEntry {
  event: 'started' | 'completed' | 'rejected'
  taskId: string
  runId: string
  loggedAt: number
  batchId?: string
  record: RequestDiagnostic
}

/**
 * 用补齐后的诊断重写 request-diagnostics.jsonl：completed 事件里的工具执行状态
 * 与 task 证据/request-diagnostics.json 完全一致，不再残留代理阶段的 UNKNOWN。
 */
export function renderRequestDiagnosticsJsonl(
  entries: readonly DiagnosticJsonlEntry[],
  merged: readonly RequestDiagnostic[],
): string {
  const scopeKey = (taskId: string | undefined, runId: string | undefined, localId: string): string =>
    `${taskId ?? ''}\u0000${runId ?? ''}\u0000${localId}`
  const byScopedId = new Map(
    merged.map((item) => [
      scopeKey(item.taskId, item.runId, item.localRequestId),
      item,
    ]),
  )
  const byLocalList = new Map<string, RequestDiagnostic[]>()
  for (const item of merged) {
    const list = byLocalList.get(item.localRequestId) ?? []
    list.push(item)
    byLocalList.set(item.localRequestId, list)
  }
  const byLocalId = new Map(
    [...byLocalList.entries()]
      .filter(([, list]) => list.length === 1)
      .map(([localId, list]) => [localId, list[0]!]),
  )
  const lines = entries.map((entry) => {
    const scoped = byScopedId.get(
      scopeKey(entry.taskId, entry.runId, entry.record.localRequestId),
    )
    const resolved =
      entry.event === 'completed'
        ? scoped ?? byLocalId.get(entry.record.localRequestId) ?? entry.record
        : entry.record
    const record =
      entry.event === 'completed' && resolved.toolExecutions
        ? { ...entry.record, toolExecutions: resolved.toolExecutions }
        : entry.record
    return JSON.stringify({
      type: 'request-diagnostic',
      ...(entry.batchId ? { batchId: entry.batchId } : {}),
      event: entry.event,
      taskId: entry.taskId,
      runId: entry.runId,
      loggedAt: entry.loggedAt,
      ...record,
    })
  })
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}
