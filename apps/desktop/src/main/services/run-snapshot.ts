import { THINKING_CHAR_LIMIT, type ChangedFile, type RuntimeEvent, type ToolStep, type TurnRecord, type Usage } from '@nioma/protocol'

/**
 * 一个进行中 run 的累计视图，只服务于「渲染层刷新后恢复」。
 *
 * 轮询队列是一次性消费的：渲染层 Cmd+R 后，刷新前已拖走的事件无法重放，
 * 而会话日志对进行中的轮次只落了 turn/start。这份快照补上中间那段：
 * 已流式输出的回答/思考、工具步骤与开始时间，随事件实时累积。
 */
export interface LiveRunSnapshot {
  runId: string
  sessionId: string
  startedAt: number
  text: string
  thinking: string
  steps: ToolStep[]
  usage?: Usage
  /** 已发生的改动（按路径去重，后来的快照覆盖前面的）；刷新后重建流式改动列表。 */
  changes: Map<string, ChangedFile>
  /** 该轮正处于上下文压缩中（自动或手动），恢复后 composer 仍要锁定。 */
  compacting: boolean
  /** 最近一次流式增量类型：用于远控进度区分「正在思考 / 正在生成回复」。 */
  lastDeltaKind?: 'text' | 'thinking'
}

/**
 * 手机发送没有桌面端的乐观回显。startRun 的应答可能先于 run.started，
 * 此时从刚写入的轮次直接构造首帧；已有流式数据时保留同一轮的累计内容。
 */
export function buildRunSnapshot(
  sessionId: string,
  start: Pick<
    TurnRecord,
    'id' | 'input' | 'attachments' | 'pickedElements' | 'quotes' | 'modelId' | 'source' | 'sourceLabel'
  >,
  snapshot?: LiveRunSnapshot,
): Extract<RuntimeEvent, { type: 'run.snapshot' }> {
  const live = snapshot?.runId === start.id && snapshot.sessionId === sessionId ? snapshot : undefined
  return {
    kind: 'event',
    type: 'run.snapshot',
    runId: start.id,
    sessionId,
    input: start.input,
    ...(start.source === 'worker' ? { source: 'worker' as const } : {}),
    ...(start.sourceLabel ? { sourceLabel: start.sourceLabel } : {}),
    attachments: start.attachments ?? [],
    ...(start.pickedElements ? { pickedElements: start.pickedElements } : {}),
    ...(start.quotes ? { quotes: start.quotes } : {}),
    ...(start.modelId ? { modelId: start.modelId } : {}),
    startedAt: live?.startedAt ?? Date.now(),
    text: live?.text ?? '',
    ...(live?.thinking ? { thinking: live.thinking } : {}),
    ...(live?.usage ? { usage: live.usage } : {}),
    steps: live ? [...live.steps] : [],
    ...(live?.changes.size ? { changes: [...live.changes.values()] } : {}),
    ...(live?.compacting ? { compacting: true } : {}),
  }
}

/**
 * 按 run 累积事件、run 结束即释放。只在主进程内存里存活，不落盘：
 * run 结束后权威记录在会话日志里，快照没有存在的必要。
 */
export class RunSnapshotStore {
  private readonly runs = new Map<string, LiveRunSnapshot>()

  /** 喂入每一条运行时事件（shell.output 除外，它有自己的快照通道）。 */
  observe(event: RuntimeEvent): void {
    if (event.type === 'run.started') {
      this.runs.set(event.runId, {
        runId: event.runId,
        sessionId: event.sessionId,
        startedAt: event.startedAt,
        text: '',
        thinking: '',
        steps: [],
        changes: new Map(),
        compacting: false,
      })
      return
    }

    if (event.type === 'run.finished') {
      this.runs.delete(event.runId)
      return
    }

    // 咨询事件发生在 run 之前，没有 runId；它不是 run 快照的一部分。
    if (event.type === 'expert.consulting') return

    const run = this.runs.get(event.runId)
    if (!run) return

    if (event.type === 'run.delta') {
      run.lastDeltaKind = event.delta.type
      if (event.delta.type === 'text') {
        run.text += event.delta.text
      } else if (run.thinking.length < THINKING_CHAR_LIMIT) {
        // 思考正文有协议上限（与日志 sidecar 一致），防止超长推理撑爆内存。
        run.thinking = (run.thinking + event.delta.text).slice(0, THINKING_CHAR_LIMIT)
      }
      return
    }

    if (event.type === 'run.usage') {
      run.usage = event.usage
      return
    }

    if (event.type === 'run.tool') {
      run.lastDeltaKind = undefined
      const index = run.steps.findIndex((step) => step.id === event.step.id)
      if (index === -1) run.steps.push(event.step)
      else run.steps[index] = event.step
      return
    }

    if (event.type === 'run.change') {
      for (const change of event.changes) run.changes.set(change.path, change)
      return
    }

    if (event.type === 'context.compacting') {
      run.compacting = true
      return
    }
    if (event.type === 'context.compacted') {
      run.compacting = false
    }
  }

  /** 异常退出结算用：取该 run 已累积的改动与工具步骤（不删除快照）。 */
  snapshotOf(runId: string): { changes: ChangedFile[]; steps: ToolStep[] } | undefined {
    const run = this.runs.get(runId)
    if (!run) return undefined
    return { changes: [...run.changes.values()], steps: [...run.steps] }
  }

  /** 该会话当前进行中的 run；没有则 undefined。 */
  forSession(sessionId: string): LiveRunSnapshot | undefined {
    for (const run of this.runs.values()) {
      if (run.sessionId === sessionId) return run
    }
    return undefined
  }
}