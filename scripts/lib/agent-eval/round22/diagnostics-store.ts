/**
 * Round 23.7：批次级请求诊断持久化。
 *
 * 修复旧实现每次 executeTask 都用 writeFileSync 覆盖 request-diagnostics.jsonl
 * 导致只保留最后一个任务的问题。这里：
 * - 每个任务写入 request-diagnostics.tasks/ 下独立快照（逐任务 JSON + JSONL）；
 * - 批次根目录 request-diagnostics.json / .jsonl 汇总本批次全部任务；
 * - 事件流式 append 落盘，异常退出也保留已经写入的事件；
 * - 批次开始重置根文件，并用 batchId 隔离，不混合不同批次；
 * - 并发任务共享 sink，materialize 同时纳入已完成快照与仍在进行的任务事件；
 * - 所有记录继续脱敏，不写入请求正文/凭据。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import {
  renderRequestDiagnosticsJsonl,
  type DiagnosticJsonlEntry,
} from './diagnostic-merge'
import { redactErrorSummary } from './diagnostics'
import type { RequestDiagnostic } from './types'

export interface DiagnosticsBatchSink {
  readonly dir: string
  readonly batchId: string
  readonly tasksDir: string
  registerTask(taskId: string, runId: string): string
  record(input: {
    taskKey: string
    taskId: string
    runId: string
    diagnostic: RequestDiagnostic
    event: 'started' | 'completed' | 'rejected'
    loggedAt?: number
  }): void
  finalizeTask(input: {
    taskKey: string
    taskId: string
    runId: string
    diagnostics: readonly RequestDiagnostic[]
    events: readonly DiagnosticJsonlEntry[]
  }): void
  materialize(): {
    batchId: string
    taskCount: number
    requestCount: number
    eventCount: number
  }
  finish(): {
    batchId: string
    taskCount: number
    requestCount: number
    eventCount: number
  }
}

interface StoredTaskSnapshot {
  batchId: string
  taskId: string
  runId: string
  taskKey: string
  startedAt: number
  generatedAt: number
  diagnostics: RequestDiagnostic[]
  events: DiagnosticJsonlEntry[]
}

interface ActiveTaskState {
  taskId: string
  runId: string
  taskKey: string
  startedAt: number
  events: DiagnosticJsonlEntry[]
  eventFilePath: string
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return cleaned || 'task'
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, path)
}

function redactDiagnostic(diagnostic: RequestDiagnostic): RequestDiagnostic {
  return {
    ...diagnostic,
    ...(diagnostic.error ? { error: redactErrorSummary(diagnostic.error) } : {}),
    ...(diagnostic.rejectionReason ? { rejectionReason: redactErrorSummary(diagnostic.rejectionReason) } : {}),
    notes: (diagnostic.notes ?? []).map((note) => redactErrorSummary(note)),
  }
}

function scopedDiagnostic(
  diagnostic: RequestDiagnostic,
  taskId: string,
  runId: string,
): RequestDiagnostic {
  const safe = redactDiagnostic(diagnostic)
  return {
    ...safe,
    taskId: safe.taskId ?? taskId,
    runId: safe.runId ?? runId,
    scopedRequestId:
      safe.scopedRequestId ?? `${taskId}#${runId}#${safe.localRequestId}${safe.sequence ? `#${safe.sequence}` : ''}`,
  }
}

export function createDiagnosticsBatch(
  dir: string,
  options: { batchId?: string } = {},
): DiagnosticsBatchSink {
  const root = resolve(dir)
  mkdirSync(root, { recursive: true })
  const tasksDir = join(root, 'request-diagnostics.tasks')
  mkdirSync(tasksDir, { recursive: true })
  const batchId = options.batchId ?? `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const jsonlPath = join(root, 'request-diagnostics.jsonl')
  const jsonPath = join(root, 'request-diagnostics.json')
  const batchToken = safeSegment(batchId).slice(0, 32)

  // 批次开始：只重置根汇总文件；逐批次任务文件通过 batchId 前缀隔离。
  writeFileSync(jsonlPath, '', 'utf8')
  atomicWrite(
    jsonPath,
    `${JSON.stringify({ batchId, generatedAt: Date.now(), taskCount: 0, requestCount: 0, tasks: [], diagnostics: [] }, null, 2)}\n`,
  )

  const active = new Map<string, ActiveTaskState>()
  const keyCounts = new Map<string, number>()
  const finished = new Set<string>()

  const taskSnapshotPath = (taskKey: string): string =>
    join(tasksDir, `${batchToken}__${safeSegment(taskKey)}.json`)
  const taskJsonlPath = (taskKey: string): string =>
    join(tasksDir, `${batchToken}__${safeSegment(taskKey)}.jsonl`)

  const readSnapshots = (): StoredTaskSnapshot[] => {
    if (!existsSync(tasksDir)) return []
    const snapshots: StoredTaskSnapshot[] = []
    for (const name of readdirSync(tasksDir)) {
      if (!name.startsWith(`${batchToken}__`) || !name.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(readFileSync(join(tasksDir, name), 'utf8')) as StoredTaskSnapshot
        if (parsed && parsed.batchId === batchId && Array.isArray(parsed.diagnostics)) {
          snapshots.push(parsed)
        }
      } catch {
        // 损坏/半写入文件忽略，不阻断其他任务。
      }
    }
    return snapshots
  }

  const materialize = (): {
    batchId: string
    taskCount: number
    requestCount: number
    eventCount: number
  } => {
    const snapshots = readSnapshots()
    const byKey = new Map<string, StoredTaskSnapshot>()
    for (const snapshot of snapshots) byKey.set(snapshot.taskKey, snapshot)
    const allTasks: StoredTaskSnapshot[] = [...byKey.values()]
    for (const state of active.values()) {
      if (finished.has(state.taskKey) || byKey.has(state.taskKey)) continue
      allTasks.push({
        batchId,
        taskId: state.taskId,
        runId: state.runId,
        taskKey: state.taskKey,
        startedAt: state.startedAt,
        generatedAt: Date.now(),
        diagnostics: [],
        events: state.events,
      })
    }
    allTasks.sort(
      (a, b) => a.startedAt - b.startedAt || a.taskKey.localeCompare(b.taskKey),
    )

    const tasksJson = allTasks.map((task) => ({
      taskId: task.taskId,
      runId: task.runId,
      taskKey: task.taskKey,
      requestCount: task.diagnostics.length,
      diagnostics: task.diagnostics.map((item) => scopedDiagnostic(item, task.taskId, task.runId)),
    }))
    const flatDiagnostics = tasksJson.flatMap((task) => task.diagnostics)
    const allEvents = allTasks.flatMap((task) =>
      (task.events ?? []).map((entry) => ({
        ...entry,
        taskId: task.taskId,
        runId: task.runId,
        batchId,
      })),
    )
    const mergedForRender = tasksJson.flatMap((task) => task.diagnostics)
    const rendered = renderRequestDiagnosticsJsonl(allEvents, mergedForRender)
    atomicWrite(jsonlPath, rendered)
    const uniqueRequests = new Set(
      flatDiagnostics.map(
        (item) =>
          item.scopedRequestId ??
          `${item.taskId ?? 'unknown'}#${item.runId ?? 'default'}#${item.localRequestId}#${item.sequence}`,
      ),
    )
    const payload = {
      batchId,
      generatedAt: Date.now(),
      taskCount: tasksJson.length,
      requestCount: uniqueRequests.size,
      eventCount: allEvents.length,
      ...(tasksJson.length === 1
        ? { taskId: tasksJson[0]!.taskId, runId: tasksJson[0]!.runId }
        : {}),
      tasks: tasksJson,
      diagnostics: flatDiagnostics,
    }
    atomicWrite(jsonPath, `${JSON.stringify(payload, null, 2)}\n`)
    return {
      batchId,
      taskCount: tasksJson.length,
      requestCount: uniqueRequests.size,
      eventCount: allEvents.length,
    }
  }

  return {
    dir: root,
    batchId,
    tasksDir,
    registerTask(taskId: string, runId: string): string {
      const base = `${safeSegment(taskId)}${runId && runId !== taskId ? `-${safeSegment(runId)}` : ''}`
      const count = (keyCounts.get(base) ?? 0) + 1
      keyCounts.set(base, count)
      const taskKey = count === 1 ? base : `${base}-${count}`
      const eventFilePath = join(tasksDir, `${batchToken}__${safeSegment(taskKey)}.events.jsonl`)
      writeFileSync(eventFilePath, '', 'utf8')
      active.set(taskKey, {
        taskId,
        runId,
        taskKey,
        startedAt: Date.now(),
        events: [],
        eventFilePath,
      })
      return taskKey
    },
    record(input): void {
      const state = active.get(input.taskKey)
      const safe = scopedDiagnostic(input.diagnostic, input.taskId, input.runId)
      const loggedAt = input.loggedAt ?? Date.now()
      const entry: DiagnosticJsonlEntry = {
        event: input.event,
        taskId: input.taskId,
        runId: input.runId,
        loggedAt,
        record: safe,
      }
      if (state) {
        state.events.push(entry)
        try {
          appendFileSync(state.eventFilePath, `${JSON.stringify({ type: 'event', batchId, ...entry })}\n`, 'utf8')
        } catch {
          // 事件流落盘失败不阻断任务。
        }
      }
      try {
        appendFileSync(
          jsonlPath,
          `${JSON.stringify({
            type: 'request-diagnostic',
            batchId,
            event: input.event,
            taskId: input.taskId,
            runId: input.runId,
            loggedAt,
            ...safe,
          })}\n`,
          'utf8',
        )
      } catch {
        // 流式事件落盘失败不阻断任务。
      }
      materialize()
    },
    finalizeTask(input): void {
      const state = active.get(input.taskKey)
      const startedAt = state?.startedAt ?? Date.now()
      const diagnostics = input.diagnostics.map((item) =>
        scopedDiagnostic(item, input.taskId, input.runId),
      )
      const events = input.events.map((entry) => ({
        ...entry,
        taskId: input.taskId,
        runId: input.runId,
        record: scopedDiagnostic(entry.record, input.taskId, input.runId),
      }))
      const snapshot: StoredTaskSnapshot = {
        batchId,
        taskId: input.taskId,
        runId: input.runId,
        taskKey: input.taskKey,
        startedAt,
        generatedAt: Date.now(),
        diagnostics,
        events,
      }
      atomicWrite(taskSnapshotPath(input.taskKey), `${JSON.stringify(snapshot, null, 2)}\n`)
      try {
        atomicWrite(
          taskJsonlPath(input.taskKey),
          renderRequestDiagnosticsJsonl(
            events.map((entry) => ({ ...entry, batchId })),
            diagnostics,
          ),
        )
      } catch {
        // 逐任务 JSONL 写入失败不阻断批次汇总。
      }
      active.delete(input.taskKey)
      finished.add(input.taskKey)
      materialize()
    },
    materialize,
    finish(): {
      batchId: string
      taskCount: number
      requestCount: number
      eventCount: number
    } {
      return materialize()
    },
  }
}

const sharedBatches = new Map<string, DiagnosticsBatchSink>()

/** executeTask 直接调用（测试/单独运行）时按目录复用隐式批次，支持并发与串行累积。 */
export function getSharedDiagnosticsBatch(dir: string): DiagnosticsBatchSink {
  const key = resolve(dir)
  let sink = sharedBatches.get(key)
  if (!sink) {
    sink = createDiagnosticsBatch(key)
    sharedBatches.set(key, sink)
  }
  return sink
}

/** 仅供测试清理进程内共享批次状态；不删除磁盘产物。 */
export function resetSharedDiagnosticsBatches(): void {
  sharedBatches.clear()
}
