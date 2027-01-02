import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  SESSION_FORMAT_VERSION,
  THINKING_CHAR_LIMIT,
  describeError,
  type AttachmentInfo,
  type ChangedFile,
  type InteractionSource,
  type InteractionVerdict,
  type PersistedTurnStatus,
  type SessionLogHeader,
  type ToolStep,
  type TurnDeliverable,
  type TurnAskAnswer,
  type TurnInteraction,
  type TurnPlan,
  type PickedElementRef,
  type RemoteApprovalDevice,
  type SelectionQuote,
  type TurnRecord,
  type TurnOutcomeSummary,
  type TurnThinking,
  type Usage,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import {
  applyLastRunEvent,
  cacheFromTurns,
  lastRunCacheMatches,
  lastRunOfVisible,
  readLastRunCache,
  writeLastRunCache,
  type LastRunCacheEntry,
} from './session-last-run-cache'

interface TurnStartEvent {
  type: 'turn/start'
  turnId: string
  input: string
  attachments?: AttachmentInfo[]
  /** 用户点选的页面元素（含批注）；随轮次落盘，刷新后历史里仍能看到。 */
  pickedElements?: PickedElementRef[]
  /** 用户从对话中划选并引用的原文；随轮次落盘，刷新后历史里仍能看到。 */
  quotes?: SelectionQuote[]
  /**
   * 这一轮实际使用的模型 id。
   *
   * 会话中途可以换模型，模型因此属于轮次；缺省表示旧日志或调用方没有传入。
   * 可选新增字段，读取侧容忍缺省，不需要抬 SESSION_FORMAT_VERSION（与
   * pickedElements / interactions 等后续增字段的处理一致）。
   */
  modelId?: string
  /** `#专家` 单轮引用：本轮采用过的顾问建议。 */
  advisor?: { expertName: string; advice: string }
  /** 自动发起的轮次来源；缺省为用户本人发言。 */
  source?: 'worker' | 'schedule'
  /** `source: 'worker'` 时外部控制端自报的名字或缩写；缺省回退「外部」。 */
  sourceLabel?: string
  /** 本轮是“继续任务”的恢复轮次：来源轮次与是否自动恢复（第二十一轮）。 */
  recovery?: { fromTurnId: string; auto?: boolean }
  at: number
}

interface TurnEndEvent {
  type: 'turn/end'
  turnId: string
  text: string
  status: PersistedTurnStatus
  changes: ChangedFile[]
  steps: ToolStep[]
  /** `present` 声明的交付物；缺省表示模型没有声明（不是“没有交付”）。 */
  deliverables?: TurnDeliverable[]
  usage?: Usage
  /** Runtime-measured turn timing; absent in events written before it existed. */
  startedAt?: number
  durationMs?: number
  /** Reasoning size only; the body lives in `thinking/{turnId}.md`. */
  thinkingChars?: number
  thinkingTruncated?: boolean
  thinkingRedacted?: boolean
  /** 委派批次汇总（第十二轮：与 TurnRecord.delegation 一致，支持重开恢复展示）。 */
  delegation?: import('@nioma/protocol').DelegationBatchSummary
  /** Pi leaf ids bracketing this turn; absent on turns logged before them. */
  piLeafId?: string
  piLeafIdBefore?: string
  /** 本轮结构化完成证据（M6.5）；旧事件缺省。 */
  outcome?: TurnOutcomeSummary
  /** 本轮中断的结构化错误（第二十一轮）；旧事件缺省。 */
  error?: import('@nioma/protocol').RunErrorInfo
  at: number
}

interface TurnRevertEvent {
  type: 'turn/revert'
  turnId: string
  path: string
  at: number
}

/**
 * 异常退出后，根据写入日志补回的一条改动。
 *
 * 写入工具已经成功改了磁盘，但进程在 turn/end 之前退出；启动对账时把这类
 * 改动补进对应轮次，撤销与改动列表才不会漏掉它。
 */
interface TurnRecoveredChangeEvent {
  type: 'turn/recovered-change'
  turnId: string
  change: ChangedFile
  at: number
}

/**
 * 分支点：当前分支只保留到 `fromTurnId` 为止（含），后面的轮次退到隐藏分支。
 *
 * 只追加、不删除：日志仍是完整历史，回退只是重新划定“哪一段是当前分支”，
 * 所以被回退的轮次仍可审计，也不需要重写文件。
 */
interface TurnBranchEvent {
  type: 'turn/branch'
  /** null 表示连第一轮也不要（从头重来）。 */
  fromTurnId: string | null
  /** 被移出分支的最后一轮，便于排查与将来的“撤销回退”。 */
  droppedFromTurnId: string | null
  at: number
}

type SessionEvent =
  | TurnStartEvent
  | TurnEndEvent
  | TurnRevertEvent
  | TurnRecoveredChangeEvent
  | TurnBranchEvent
  | InteractionSettledEvent

/**
 * 一次人工交互的裁决事实，按轮次归档。
 *
 * 它是 log-only：进会话日志、不进模型上下文。记在会话里而不是只进按天分文件的
 * 审计日志，是因为"这轮为什么被拒"必须能从对话本身回答 —— 导出、分叉、回退
 * 都会带走它，而改不了审计文件。
 */
interface InteractionSettledEvent {
  type: 'interaction/settled'
  /** 发生在这条轮次里（就是 runId）。 */
  turnId: string
  interactionId: string
  kind: TurnInteraction['kind']
  verdict: InteractionVerdict
  source: InteractionSource
  tool?: string
  ruleId?: string
  ruleTitle?: string
  /** 方案事实（`kind: 'plan'`）：用户当时看到的版本。 */
  plan?: TurnPlan
  /** 提问事实（`kind: 'ask_user'`）：问题与用户的选择。 */
  answers?: TurnAskAnswer[]
  /** 远程审批来源设备（`source: 'remote'`）。 */
  remoteDevice?: RemoteApprovalDevice
  waitedMs?: number
  at: number
}

/** 一段会话日志的解析结果。 */
export interface SessionLogView {
  /** 当前分支上的轮次，按发生顺序。 */
  turns: TurnRecord[]
  /** 日志里出现过分支点（会话被回退过）。 */
  branched: boolean
  /**
   * 这份日志按哪一版格式读取（读不到 header 的老日志按 v0 处理）。
   * 回退、分叉、导出等需要判断“这条历史是怎么写的”时用它，而不是猜字段。
   */
  formatVersion: number
  /**
   * 无法解析、被跳过的行数。大于 0 说明文件被截断或手改过，
   * 其余可读轮次仍照常返回 —— 局部损坏不吞掉整份历史，但也不假装完整。
   */
  damagedLines: number
}

/** 引入 header 之前写下的日志：没有版本行，按 v0 读取再由迁移链升级。 */
const LEGACY_SESSION_FORMAT_VERSION = 0

interface ParsedSessionLog {
  formatVersion: number
  damagedLines: number
  events: SessionEvent[]
}

/**
 * 事件迁移链：每一步只把旧形状升到下一版，读取逻辑本身不背历史兼容。
 *
 * v0 → v1 是恒等变换：v0 只是缺 header，事件字段与 v1 相同，新增字段在读取侧
 * 本来就允许缺省。以后改事件形状时在这里插一步，并补一条旧样本测试。
 */
const SESSION_EVENT_MIGRATIONS: Record<number, (events: SessionEvent[]) => SessionEvent[]> = {
  0: (events) => events,
}

/**
 * 逐行解析成事件，同时确认格式版本与损坏行数。
 *
 * 版本高于当前程序时直接拒绝：静默忽略未知事件会让“没读到”伪装成“没有”，
 * 那比打不开更危险。低版本交给迁移链，缺 header 的老文件按 v0 处理。
 */
function parseSessionLog(text: string): ParsedSessionLog {
  const events: SessionEvent[] = []
  let formatVersion = LEGACY_SESSION_FORMAT_VERSION
  let damagedLines = 0
  let sawContent = false

  for (const line of text.split('\n')) {
    if (!line.trim()) continue

    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      damagedLines += 1
      continue
    }
    if (typeof raw !== 'object' || raw === null) {
      damagedLines += 1
      continue
    }

    const event = raw as { type?: unknown; formatVersion?: unknown }
    if (typeof event.type !== 'string') {
      damagedLines += 1
      continue
    }

    if (event.type === 'session/header') {
      // 只认第一行。中段出现的 header 说明文件被拼接或手改过：不能据此改版本，
      // 也不该把整份历史判死，按损坏行计数后继续读后面的事件。
      if (sawContent) {
        damagedLines += 1
        continue
      }
      const version = event.formatVersion
      if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
        damagedLines += 1
        continue
      }
      if (version > SESSION_FORMAT_VERSION) {
        throw new Error(
          describeError(
            'SESSION_FORMAT_UNSUPPORTED',
            `日志版本 v${version}，当前最高支持 v${SESSION_FORMAT_VERSION}`,
          ),
        )
      }
      formatVersion = version
      sawContent = true
      continue
    }

    sawContent = true
    events.push(event as SessionEvent)
  }

  return { formatVersion, damagedLines, events }
}

/** 把解析到的事件升到当前版本；缺少某一步迁移属于程序缺陷，不静默跳过。 */
function migrateSessionEvents(parsed: ParsedSessionLog): SessionEvent[] {
  let events = parsed.events
  for (let version = parsed.formatVersion; version < SESSION_FORMAT_VERSION; version += 1) {
    const migrate = SESSION_EVENT_MIGRATIONS[version]
    if (!migrate) {
      throw new Error(`会话记录迁移缺失：v${version} → v${version + 1}`)
    }
    events = migrate(events)
  }
  return events
}

/** 日志路径：事件文件在会话目录下固定叫 `events.jsonl`。 */
export function sessionEventsPath(sessionsDir: string, sessionId: string): string {
  return join(sessionsDir, sessionId, 'events.jsonl')
}

/**
 * 把整份日志文本解析并折叠为「当前分支 + 格式事实」。
 *
 * 纯函数版本供 `SessionLog.readSession` 与索引工作线程共用：扫描路径与索引
 * 路径必须用同一套解析/折叠规则（header 版本检查、损坏行跳过、`turn/branch`
 * 折叠、`interrupted` 合成），否则索引里的轮次会与直接扫描不一致。
 * 版本高于当前程序时抛 `SESSION_FORMAT_UNSUPPORTED`。
 */
export function parseSessionLogText(
  text: string,
  options: ReadSessionOptions = {},
): SessionLogView {
  const parsed = parseSessionLog(text)
  const events = migrateSessionEvents(parsed)
  const { turns, branched } = foldSessionEvents(events, options)
  return { turns, branched, formatVersion: parsed.formatVersion, damagedLines: parsed.damagedLines }
}

/**
 * 由已解析的记录对象（例如加密日志按索引解密出的窗口）走与明文完全相同的
 * 版本校验 / 迁移 / 折叠逻辑；用于分页读取避免重新构造整份 JSONL。
 */
export function parseSessionLogRecords(
  records: unknown[],
  options: ReadSessionOptions = {},
): SessionLogView {
  const events: SessionEvent[] = []
  let formatVersion = LEGACY_SESSION_FORMAT_VERSION
  let damagedLines = 0
  let sawContent = false
  for (const raw of records) {
    if (typeof raw !== 'object' || raw === null) {
      damagedLines += 1
      continue
    }
    const event = raw as { type?: unknown; formatVersion?: unknown }
    if (typeof event.type !== 'string') {
      damagedLines += 1
      continue
    }
    if (event.type === 'session/header') {
      if (sawContent) {
        damagedLines += 1
        continue
      }
      const version = event.formatVersion
      if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
        damagedLines += 1
        continue
      }
      if (version > SESSION_FORMAT_VERSION) {
        throw new Error(
          describeError(
            'SESSION_FORMAT_UNSUPPORTED',
            `日志版本 v${version}，当前最高支持 v${SESSION_FORMAT_VERSION}`,
          ),
        )
      }
      formatVersion = version
      sawContent = true
      continue
    }
    sawContent = true
    events.push(event as SessionEvent)
  }
  const parsed: ParsedSessionLog = { formatVersion, damagedLines, events }
  const migrated = migrateSessionEvents(parsed)
  const { turns, branched } = foldSessionEvents(migrated, options)
  return { turns, branched, formatVersion, damagedLines }
}

/** 从磁盘读一份日志；文件不存在返回空视图（与 `SessionLog.readSession` 一致）。 */
export function readSessionLogView(path: string, options: ReadSessionOptions = {}): SessionLogView {
  if (!existsSync(path)) {
    return { turns: [], branched: false, formatVersion: SESSION_FORMAT_VERSION, damagedLines: 0 }
  }
  return parseSessionLogText(readFileSync(path, 'utf8'), options)
}

/** 异步版本：会话历史 IPC 使用，避免大日志同步读取阻塞主进程事件循环。 */
export async function readSessionLogViewAsync(
  path: string,
  options: ReadSessionOptions = {},
): Promise<SessionLogView> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return { turns: [], branched: false, formatVersion: SESSION_FORMAT_VERSION, damagedLines: 0 }
    }
    throw error
  }
  return parseSessionLogText(text, options)
}

/** 判断错误是否来自「日志版本高于当前程序」；索引侧据此归为 failed。 */
export function isSessionFormatUnsupportedError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('SESSION_FORMAT_UNSUPPORTED:')
}

/**
 * 把当前版本的事件折叠成轮次。
 *
 * 遍历时维护一个 `visible` 序列：普通事件追加，`turn/branch` 把尾部截掉。
 * 这样多次回退、回退后再发新消息都能自然叠加，不需要递归回溯。
 *
 * 只有 `turn/start` 没有 `turn/end` 的轮次（进程在运行中死了）会被补成
 * `interrupted` 而非丢弃：丢掉它等于让用户发过的那句话在重启后消失。
 * 补的是**读模型**，不往日志里写任何事件：日志层无法区分“这轮还在跑”
 * 和“这轮已经死了”，只有调用方知道，所以是否当成中断由 `activeSession`
 * 决定。
 */
export function foldSessionEvents(
  events: SessionEvent[],
  options: ReadSessionOptions,
): { turns: TurnRecord[]; branched: boolean } {
  const starts = new Map<
    string,
    {
      input: string
      attachments?: AttachmentInfo[]
      pickedElements?: PickedElementRef[]
      quotes?: SelectionQuote[]
      modelId?: string
      advisor?: { expertName: string; advice: string }
      source?: 'worker' | 'schedule'
      /** 外部控制端自报的名字或缩写；缺省回退「外部」。 */
      sourceLabel?: string
      recovery?: { fromTurnId: string; auto?: boolean }
      at: number
    }
  >()
  const ends = new Map<string, Omit<TurnEndEvent, 'type' | 'turnId'>>()
  const reverted = new Map<string, Set<string>>()
  /** turnId → 异常退出后由写入日志补回的改动。 */
  const recovered = new Map<string, ChangedFile[]>()
  /** turnId → 这轮里结算过的交互（审批 / 提问）。 */
  const interactions = new Map<string, TurnInteraction[]>()
  /** 当前分支上的轮次（按发生顺序）。 */
  const visible: string[] = []
  const seen = new Set<string>()
  let branched = false

  for (const event of events) {
    if (event.type === 'turn/start') {
      starts.set(event.turnId, {
        input: event.input,
        ...(event.attachments ? { attachments: event.attachments } : {}),
        ...(event.pickedElements ? { pickedElements: event.pickedElements } : {}),
        ...(event.quotes ? { quotes: event.quotes } : {}),
        ...(event.modelId ? { modelId: event.modelId } : {}),
        ...(event.advisor ? { advisor: event.advisor } : {}),
        ...(event.source ? { source: event.source } : {}),
        ...(event.sourceLabel ? { sourceLabel: event.sourceLabel } : {}),
        ...(event.recovery ? { recovery: event.recovery } : {}),
        at: event.at,
      })
      // A turn appears on the branch when it starts, even if its end event is
      // still pending (the pane shows it as running).
      if (!seen.has(event.turnId)) {
        seen.add(event.turnId)
        visible.push(event.turnId)
      }
    } else if (event.type === 'turn/end') {
      ends.set(event.turnId, {
        text: event.text,
        status: event.status,
        changes: event.changes,
        steps: event.steps,
        ...(Array.isArray(event.deliverables) && event.deliverables.length > 0
          ? { deliverables: event.deliverables }
          : {}),
        ...(event.usage ? { usage: event.usage } : {}),
        ...(typeof event.startedAt === 'number' ? { startedAt: event.startedAt } : {}),
        ...(typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {}),
        ...(typeof event.thinkingChars === 'number' ? { thinkingChars: event.thinkingChars } : {}),
        ...(event.thinkingTruncated ? { thinkingTruncated: true } : {}),
        ...(event.thinkingRedacted ? { thinkingRedacted: true } : {}),
        ...(typeof event.piLeafId === 'string' ? { piLeafId: event.piLeafId } : {}),
        ...(typeof event.piLeafIdBefore === 'string'
          ? { piLeafIdBefore: event.piLeafIdBefore }
          : {}),
        ...(event.outcome ? { outcome: event.outcome } : {}),
        ...(event.delegation ? { delegation: event.delegation } : {}),
        ...(event.error ? { error: event.error } : {}),
        at: event.at,
      })
    } else if (event.type === 'turn/revert') {
      const set = reverted.get(event.turnId) ?? new Set<string>()
      set.add(event.path)
      reverted.set(event.turnId, set)
    } else if (event.type === 'turn/recovered-change') {
      const list = recovered.get(event.turnId) ?? []
      list.push(event.change)
      recovered.set(event.turnId, list)
    } else if (event.type === 'interaction/settled') {
      const list = interactions.get(event.turnId) ?? []
      list.push({
        id: event.interactionId,
        kind: event.kind,
        verdict: event.verdict,
        source: event.source,
        ...(event.tool ? { tool: event.tool } : {}),
        ...(event.ruleId ? { ruleId: event.ruleId } : {}),
        ...(event.ruleTitle ? { ruleTitle: event.ruleTitle } : {}),
        ...(event.plan ? { plan: event.plan } : {}),
        ...(event.answers && event.answers.length > 0 ? { answers: event.answers } : {}),
        ...(event.remoteDevice ? { remoteDevice: event.remoteDevice } : {}),
        ...(typeof event.waitedMs === 'number' ? { waitedMs: event.waitedMs } : {}),
        at: event.at,
      })
      interactions.set(event.turnId, list)
    } else if (event.type === 'turn/branch') {
      branched = true
      if (options.includeHidden) continue
      if (event.fromTurnId === null) {
        visible.length = 0
        continue
      }
      const index = visible.indexOf(event.fromTurnId)
      // 目标不在当前分支上（日志被手改、或引用了已回退的轮次）：忽略这条
      // 分支事件，宁可少截也不要把用户看得见的对话误删。
      if (index >= 0) visible.length = index + 1
    }
  }

  const turns: TurnRecord[] = []

  /** Interactions survive an unfinished turn too: a crash does not undo a decision. */
  const withInteractions = (turnId: string): { interactions?: TurnInteraction[] } => {
    const list = interactions.get(turnId)
    return list && list.length > 0 ? { interactions: list } : {}
  }

  for (const turnId of visible) {
    const end = ends.get(turnId)
    const start = starts.get(turnId)
    // A turn with no end event either is still running or died with the
    // process. Report the latter as interrupted instead of hiding the user's
    // own message; a session with a live run keeps its turn out of history
    // because the live event stream is already rendering it.
    if (!end) {
      if (options.activeSession || !start) continue
      turns.push({
        id: turnId,
        input: start.input,
        attachments: start.attachments ?? [],
        ...(start.pickedElements ? { pickedElements: start.pickedElements } : {}),
        ...(start.quotes ? { quotes: start.quotes } : {}),
        ...(start.modelId ? { modelId: start.modelId } : {}),
        ...(start.advisor ? { advisor: start.advisor } : {}),
        ...(start.source ? { source: start.source } : {}),
        ...(start.sourceLabel ? { sourceLabel: start.sourceLabel } : {}),
        text: '',
        status: 'interrupted',
        changes: recovered.get(turnId) ?? [],
        steps: [],
        startedAt: start.at,
        // When it died is unknowable; reusing the start keeps the span at zero
        // instead of inventing a duration.
        finishedAt: start.at,
        ...withInteractions(turnId),
      })
      continue
    }
    const revertedPaths = reverted.get(turnId) ?? new Set<string>()
    const endChanges = Array.isArray(end.changes) ? end.changes : []
    const knownPaths = new Set(endChanges.map((change) => change.path))
    const changes = [
      ...endChanges,
      ...(recovered.get(turnId) ?? []).filter((change) => !knownPaths.has(change.path)),
    ].map((change) => ({
      ...change,
      reverted: revertedPaths.has(change.path) ? true : change.reverted,
    }))
    // Prefer the runtime's own stamp so `startedAt + durationMs` stays
    // self-consistent; legacy events only have the turn/start stamp.
    const startedAt = end.startedAt ?? start?.at
    // A turn logged without turn/start has no measurable start: report no
    // duration instead of a misleading 0 ms.
    const durationMs =
      typeof end.durationMs === 'number'
        ? end.durationMs
        : startedAt !== undefined
          ? Math.max(0, end.at - startedAt)
          : undefined
    turns.push({
      id: turnId,
      input: start?.input ?? '',
      attachments: start?.attachments ?? [],
      ...(start?.pickedElements ? { pickedElements: start.pickedElements } : {}),
      ...(start?.quotes ? { quotes: start.quotes } : {}),
      ...(start?.modelId ? { modelId: start.modelId } : {}),
      ...(start?.advisor ? { advisor: start.advisor } : {}),
      ...(start?.source ? { source: start.source } : {}),
      ...(start?.sourceLabel ? { sourceLabel: start.sourceLabel } : {}),
      ...(start?.recovery ? { recovery: start.recovery } : {}),
      text: end.text,
      status: end.status,
      changes,
      steps: Array.isArray(end.steps) ? end.steps : [],
      ...(end.deliverables ? { deliverables: end.deliverables } : {}),
      ...(end.usage ? { usage: end.usage } : {}),
      startedAt: startedAt ?? end.at,
      finishedAt: end.at,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(typeof end.thinkingChars === 'number' ? { thinkingChars: end.thinkingChars } : {}),
      ...(end.thinkingTruncated ? { thinkingTruncated: true } : {}),
      ...(end.thinkingRedacted ? { thinkingRedacted: true } : {}),
      ...(end.piLeafId ? { piLeafId: end.piLeafId } : {}),
      ...(end.piLeafIdBefore ? { piLeafIdBefore: end.piLeafIdBefore } : {}),
      ...(end.outcome ? { outcome: end.outcome } : {}),
      ...(end.delegation ? { delegation: end.delegation } : {}),
      ...(end.error ? { error: end.error } : {}),
      ...withInteractions(turnId),
    })
  }

  return { turns, branched }
}

/** 读日志时需要外部告知的事实。 */
export interface ReadSessionOptions {
  /**
   * 这个会话此刻有 run 在跑。运行中的轮会正常缺少 `turn/end`，不能当成中断。
   * 由调用方（知道 run 状态的一层）传入，日志层不自己猜。
   */
  activeSession?: boolean
  /** 忽略分支点，返回全部历史轮次（找出被回退隐藏的改动）。 */
  includeHidden?: boolean
}

export type SessionLogAppendListener = (sessionId: string) => void

/**
 * 会话日志的最小存储后端抽象（可选；缺省沿用现有明文文件布局）。
 *
 * 仅覆盖日志读写所需的三个操作：读全文、追加事件、读写推理旁路文件。
 * 生产默认路径不传该参数，行为与既有实现逐字节一致；加密存储适配原型通过
 * 实现该接口接入真实 SessionLog / 历史读取 / 索引链路。
 */
export interface SessionTurnsPage {
  turns: TurnRecord[]
  /** 结果之前是否还有更多历史轮次（未全量解密即可判定）。 */
  hasMore: boolean
  branched: boolean
  formatVersion: number
  damagedLines: number
}

export interface SessionLogStorage {
  readText(sessionId: string): string | null
  appendEvent(sessionId: string, event: unknown): void
  readThinking(sessionId: string, turnId: string): string | null
  writeThinking(sessionId: string, turnId: string, text: string): void
  /** 可选：列出该会话已持久化思考旁路的 turnId（备份/恢复用）。 */
  listThinkingTurnIds?(sessionId: string): string[]
  dirFor(sessionId: string): string
  /** 可选分页接口：按完整轮次边界读取最近 N 轮，不要求全量解密历史。 */
  readRecentTurns?(sessionId: string, limit: number, options?: ReadSessionOptions): SessionTurnsPage
  /** 可选分页接口：读取指定轮次之前的 N 轮；游标不可见时返回 null。 */
  readTurnsBefore?(
    sessionId: string,
    cursorTurnId: string,
    limit: number,
    options?: ReadSessionOptions,
  ): SessionTurnsPage | null
  /** 可选按 turnId 定位当前分支上的可见轮次；隐藏/缺失返回 null。 */
  readTurnById?(sessionId: string, turnId: string, options?: ReadSessionOptions): TurnRecord | null
  /** 可选资源治理：释放某会话的写句柄（删除会话/关闭项目时）。 */
  releaseSession?(sessionId: string): { released: boolean; error?: string }
  /** 可选显式删除会话日志与存在性标记（仅显式删除语义使用；普通删会话不调用）。 */
  deleteSession?(sessionId: string): void
}

function lastRunOfTurns(
  turns: ReadonlyArray<{ id: string; status: PersistedTurnStatus }>,
): { id: string; status: PersistedTurnStatus } | undefined {
  const last = turns[turns.length - 1]
  if (!last || typeof last.id !== 'string' || !last.id) return undefined
  return { id: last.id, status: last.status }
}

function pageFromView(
  view: SessionLogView,
  start: number,
  end: number = view.turns.length,
): SessionTurnsPage {
  return {
    turns: view.turns.slice(start, end),
    hasMore: start > 0,
    branched: view.branched,
    formatVersion: view.formatVersion,
    damagedLines: view.damagedLines,
  }
}

export class SessionLog {
  private readonly appendListeners = new Set<SessionLogAppendListener>()
  private readonly storage: SessionLogStorage | undefined
  /** 已落盘 turn/end 的 turnId 缓存：终态补偿重试不得重复追加同一轮结束事件。 */
  private readonly endedTurns = new Set<string>()
  /** 启动读取时生成但尚未落盘的最后轮次缓存（延后到窗口加载后刷出，避免首屏前写 200 个文件）。 */
  private readonly pendingLastRunCaches = new Map<string, LastRunCacheEntry>()

  constructor(
    private readonly sessionsDir: string = join(getConfigDir(), 'sessions'),
    storage?: SessionLogStorage,
  ) {
    this.storage = storage
  }

  /**
   * 订阅事件落盘（turn/start、turn/end、turn/branch、turn/revert、
   * turn/recovered-change、interaction/settled 全部经 {@link append}）。
   *
   * 通知只用于派生缓存失效（搜索索引 touch），监听者异常不影响日志写入；
   * 返回取消订阅函数。
   */
  onAppend(listener: SessionLogAppendListener): () => void {
    this.appendListeners.add(listener)
    return () => {
      this.appendListeners.delete(listener)
    }
  }

  appendTurnStart(
    sessionId: string,
    turnId: string,
    input: string,
    attachments: AttachmentInfo[] = [],
    pickedElements: PickedElementRef[] = [],
    meta: {
      modelId?: string
      advisor?: { expertName: string; advice: string }
      source?: 'worker' | 'schedule'
      sourceLabel?: string
      quotes?: SelectionQuote[]
      recovery?: { fromTurnId: string; auto?: boolean }
    } = {},
  ): void {
    this.append(sessionId, {
      type: 'turn/start',
      turnId,
      input,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(pickedElements.length > 0 ? { pickedElements } : {}),
      ...(meta.quotes && meta.quotes.length > 0 ? { quotes: meta.quotes } : {}),
      ...(meta.modelId ? { modelId: meta.modelId } : {}),
      ...(meta.advisor ? { advisor: meta.advisor } : {}),
      ...(meta.source ? { source: meta.source } : {}),
      ...(meta.sourceLabel ? { sourceLabel: meta.sourceLabel } : {}),
      ...(meta.recovery ? { recovery: meta.recovery } : {}),
      at: Date.now(),
    })
  }

  appendTurnEnd(
    sessionId: string,
    turn: {
      id: string
      text: string
      status: PersistedTurnStatus
      changes: ChangedFile[]
      steps?: ToolStep[]
      deliverables?: TurnDeliverable[]
      usage?: Usage
      startedAt?: number
      durationMs?: number
      /** Full reasoning for this turn; written to the sidecar, not the log. */
      thinking?: string
      thinkingRedacted?: boolean
      /** Pi leaf ids bracketing this turn; used to anchor a fork. */
      piLeafId?: string
      piLeafIdBefore?: string
      /** 本轮结构化完成证据；缺省表示未提供（旧数据或非运行时路径）。 */
      outcome?: TurnOutcomeSummary
      /** 委派批次汇总（父轮结束时由主进程传入）。 */
      delegation?: import('@nioma/protocol').DelegationBatchSummary
      /** 本轮中断的结构化错误（第二十一轮）；缺省表示正常结束/旧调用。 */
      error?: import('@nioma/protocol').RunErrorInfo
    },
  ): void {
    const endKey = `${sessionId}:${turn.id}`
    if (this.endedTurns.has(endKey)) return
    const thinking = turn.thinking?.trim() ?? ''
    const stored = thinking ? this.appendThinking(sessionId, turn.id, thinking) : undefined

    this.append(sessionId, {
      type: 'turn/end',
      turnId: turn.id,
      text: turn.text,
      status: turn.status,
      changes: turn.changes,
      steps: turn.steps ?? [],
      ...(turn.deliverables && turn.deliverables.length > 0
        ? { deliverables: turn.deliverables }
        : {}),
      ...(turn.usage ? { usage: turn.usage } : {}),
      ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
      ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
      ...(stored
        ? {
            thinkingChars: stored.chars,
            ...(stored.truncated ? { thinkingTruncated: true } : {}),
          }
        : {}),
      // A redacted marker only makes sense when nothing readable was stored.
      ...(turn.thinkingRedacted && !thinking ? { thinkingRedacted: true } : {}),
      ...(turn.piLeafId ? { piLeafId: turn.piLeafId } : {}),
      ...(turn.piLeafIdBefore ? { piLeafIdBefore: turn.piLeafIdBefore } : {}),
      ...(turn.outcome ? { outcome: turn.outcome } : {}),
      ...(turn.delegation ? { delegation: turn.delegation } : {}),
      ...(turn.error ? { error: turn.error } : {}),
      at: Date.now(),
    })
    this.endedTurns.add(endKey)
    if (this.endedTurns.size > 4096) {
      const oldest = this.endedTurns.values().next().value
      if (typeof oldest === 'string') this.endedTurns.delete(oldest)
    }
  }

  /**
   * Reasoning body of one turn, for the UI to load on expand. Returns null when
   * the turn never persisted reasoning (non-reasoning model, or an old turn).
   */
  readThinking(sessionId: string, turnId: string): TurnThinking | null {
    if (this.storage) {
      const text = this.storage.readThinking(sessionId, turnId)
      return text === null ? null : { text }
    }
    const path = this.thinkingPathFor(sessionId, turnId)
    if (!existsSync(path)) return null
    return { text: readFileSync(path, 'utf8') }
  }

  /**
   * Sidecar write, bounded by the protocol's sanity limit. Kept in its own file
   * so `events.jsonl` stays small enough to read whole on session open.
   */
  private appendThinking(
    sessionId: string,
    turnId: string,
    text: string,
  ): { chars: number; truncated: boolean } {
    const truncated = text.length > THINKING_CHAR_LIMIT
    const stored = truncated ? text.slice(0, THINKING_CHAR_LIMIT) : text
    if (this.storage) {
      this.storage.writeThinking(sessionId, turnId, stored)
      return { chars: stored.length, truncated }
    }
    const path = this.thinkingPathFor(sessionId, turnId)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, stored, 'utf8')
    return { chars: stored.length, truncated }
  }

  appendRevert(sessionId: string, turnId: string, path: string): void {
    this.append(sessionId, {
      type: 'turn/revert',
      turnId,
      path,
      at: Date.now(),
    })
  }

  /** 启动对账补回的改动（见 turn/recovered-change）。 */
  appendRecoveredChange(sessionId: string, turnId: string, change: ChangedFile): void {
    this.append(sessionId, {
      type: 'turn/recovered-change',
      turnId,
      change,
      at: Date.now(),
    })
  }

  /**
   * Record how one approval / question ended.
   *
   * Best effort by design: a failed audit write must never abort a run or a
   * tool call. The daily audit file still gets its own line; this one makes the
   * conversation self-describing.
   */
  appendInteraction(sessionId: string, record: TurnInteraction & { turnId: string }): void {
    const { turnId, ...rest } = record
    try {
      this.append(sessionId, {
        type: 'interaction/settled',
        turnId,
        interactionId: rest.id,
        kind: rest.kind,
        verdict: rest.verdict,
        source: rest.source,
        ...(rest.tool ? { tool: rest.tool } : {}),
        ...(rest.ruleId ? { ruleId: rest.ruleId } : {}),
        ...(rest.ruleTitle ? { ruleTitle: rest.ruleTitle } : {}),
        ...(rest.plan ? { plan: rest.plan } : {}),
        ...(rest.answers && rest.answers.length > 0 ? { answers: rest.answers } : {}),
        ...(rest.remoteDevice ? { remoteDevice: rest.remoteDevice } : {}),
        ...(typeof rest.waitedMs === 'number' ? { waitedMs: rest.waitedMs } : {}),
        at: rest.at,
      })
    } catch {
      // Audit is not worth failing a turn over.
    }
  }

  getTurn(sessionId: string, turnId: string): TurnRecord | undefined {
    return this.readTurns(sessionId).find((turn) => turn.id === turnId)
  }

  /** 不限当前分支：被回退隐藏的轮次也能找到（撤销改动仍需可达）。 */
  getTurnIncludingHidden(sessionId: string, turnId: string): TurnRecord | undefined {
    return this.readAllTurns(sessionId).find((turn) => turn.id === turnId)
  }

  /** 全部轮次（含隐藏分支），按发生顺序。 */
  readAllTurns(sessionId: string): TurnRecord[] {
    return this.readSession(sessionId, { includeHidden: true }).turns
  }

  /**
   * 回退到某一轮之前：当前分支只保留到 `fromTurnId` 为止。
   * `droppedFromTurnId` 只是记录被移走的末轮，供排查与以后的撤销使用。
   */
  appendBranch(sessionId: string, fromTurnId: string | null, droppedFromTurnId: string | null): void {
    this.append(sessionId, { type: 'turn/branch', fromTurnId, droppedFromTurnId, at: Date.now() })
  }

  readTurns(sessionId: string, options?: ReadSessionOptions): TurnRecord[] {
    return this.readSession(sessionId, options).turns
  }

  /**
   * 启动恢复专用：返回该会话当前分支最后一条可见轮次（id 与持久化状态）。
   *
   * 明文存储优先读旁路 `last-run-cache.json`：日志文件未被改写时避免整份解析，
   * 启动读取量只与轮次 id/状态有关，与历史正文字节数无关。缓存缺失、损坏、
   * 与日志大小/mtime/inode 不一致或格式版本变化时回退原完整解析并重建。
   * 加密存储沿用全量读取。设置 `NIOMA_LAST_RUN_CACHE=off` 可整体回退全量路径。
   */
  readLastRun(sessionId: string): { id: string; status: PersistedTurnStatus } | undefined {
    if (this.storage || !this.lastRunCacheEnabled()) {
      return lastRunOfTurns(this.readSession(sessionId).turns)
    }
    const path = this.pathFor(sessionId)
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const cachePath = this.lastRunCachePathFor(sessionId)
    const cached = this.pendingLastRunCaches.get(sessionId) ?? readLastRunCache(cachePath)
    if (cached && lastRunCacheMatches(cached, stat)) {
      const last = lastRunOfVisible(cached.visible)
      return last ? { id: last.id, status: last.status } : undefined
    }
    const view = this.readSession(sessionId)
    // O1：首次缺失缓存时只放内存，由窗口加载后的 flushLastRunCaches() 批量落盘，
    // 避免启动窗口创建前同步写大量小文件拉长首屏时间。
    this.pendingLastRunCaches.set(sessionId, cacheFromTurns(view.turns, stat))
    return lastRunOfTurns(view.turns)
  }

  /** 把启动期内存中的最后轮次缓存批量写入磁盘；返回写入数量。 */
  flushLastRunCaches(): number {
    if (this.storage || !this.lastRunCacheEnabled() || this.pendingLastRunCaches.size === 0) return 0
    let written = 0
    for (const [sessionId, entry] of [...this.pendingLastRunCaches]) {
      try {
        writeLastRunCache(this.lastRunCachePathFor(sessionId), entry)
        written += 1
        this.pendingLastRunCaches.delete(sessionId)
      } catch {
        // 写入失败保留在内存，后续可重试或下次启动重建。
      }
    }
    return written
  }

  /** 异步读取会话历史（主进程 IPC 大日志路径用，不阻塞事件循环）。 */
  async readTurnsAsync(sessionId: string, options?: ReadSessionOptions): Promise<TurnRecord[]> {
    if (this.storage) return this.readTurns(sessionId, options)
    const view = await readSessionLogViewAsync(this.pathFor(sessionId), options)
    return view.turns
  }

  /**
   * 读取最近 limit 个完整轮次（分页读取真实业务入口）。
   * 加密存储走只读按需解密；明文存储沿用现有全量解析再切片。
   */
  readRecentTurns(
    sessionId: string,
    limit: number,
    options: ReadSessionOptions = {},
  ): SessionTurnsPage {
    const safeLimit = Math.max(1, Math.floor(limit))
    if (this.storage?.readRecentTurns) {
      return this.storage.readRecentTurns(sessionId, safeLimit, options)
    }
    const view = this.readSession(sessionId, options)
    const start = Math.max(0, view.turns.length - safeLimit)
    return {
      turns: view.turns.slice(start),
      hasMore: start > 0,
      branched: view.branched,
      formatVersion: view.formatVersion,
      damagedLines: view.damagedLines,
    }
  }

  /** 异步读取最近 limit 个完整轮次（IPC 分页首载用，明文路径异步读文件）。 */
  async readRecentTurnsAsync(
    sessionId: string,
    limit: number,
    options: ReadSessionOptions = {},
  ): Promise<SessionTurnsPage> {
    const safeLimit = Math.max(1, Math.floor(limit))
    if (this.storage?.readRecentTurns) {
      return this.storage.readRecentTurns(sessionId, safeLimit, options)
    }
    const view = this.storage
      ? this.readSession(sessionId, options)
      : await readSessionLogViewAsync(this.pathFor(sessionId), options)
    return pageFromView(view, Math.max(0, view.turns.length - safeLimit))
  }

  /** 异步读取 cursorTurnId 之前的 limit 个轮次；游标不可见返回 null。 */
  async readTurnsBeforeAsync(
    sessionId: string,
    cursorTurnId: string,
    limit: number,
    options: ReadSessionOptions = {},
  ): Promise<SessionTurnsPage | null> {
    const safeLimit = Math.max(1, Math.floor(limit))
    if (this.storage?.readTurnsBefore) {
      return this.storage.readTurnsBefore(sessionId, cursorTurnId, safeLimit, options)
    }
    const view = this.storage
      ? this.readSession(sessionId, options)
      : await readSessionLogViewAsync(this.pathFor(sessionId), options)
    const index = view.turns.findIndex((turn) => turn.id === cursorTurnId)
    if (index < 0) return null
    return pageFromView(view, Math.max(0, index - safeLimit), index)
  }

  /** 读取 cursorTurnId 之前的 limit 个完整轮次；游标不可见返回 null。 */
  readTurnsBefore(
    sessionId: string,
    cursorTurnId: string,
    limit: number,
    options: ReadSessionOptions = {},
  ): SessionTurnsPage | null {
    const safeLimit = Math.max(1, Math.floor(limit))
    if (this.storage?.readTurnsBefore) {
      return this.storage.readTurnsBefore(sessionId, cursorTurnId, safeLimit, options)
    }
    const view = this.readSession(sessionId, options)
    const index = view.turns.findIndex((turn) => turn.id === cursorTurnId)
    if (index < 0) return null
    const end = index
    const start = Math.max(0, end - safeLimit)
    return {
      turns: view.turns.slice(start, end),
      hasMore: start > 0,
      branched: view.branched,
      formatVersion: view.formatVersion,
      damagedLines: view.damagedLines,
    }
  }

  /** 按 turnId 定位一轮（供 MessageNav / 搜索定位）；未找到或不在当前分支返回 null。 */
  readTurnById(
    sessionId: string,
    turnId: string,
    options: ReadSessionOptions = {},
  ): TurnRecord | null {
    if (this.storage?.readTurnById) {
      return this.storage.readTurnById(sessionId, turnId, options)
    }
    const view = this.readSession(sessionId, options)
    return view.turns.find((turn) => turn.id === turnId) ?? null
  }

  /**
   * 解析日志为“当前分支 + 分支标记 + 格式事实”。
   *
   * 读取分三步：先逐行解析并确认版本（见 {@link parseSessionLog}），再把旧版本
   * 事件升到当前版本，最后折叠成轮次。版本不支持时抛 `SESSION_FORMAT_UNSUPPORTED`
   * 而不是返回空列表：空列表会让“读不了”看起来像“没有对话”。
   */
  readSession(sessionId: string, options: ReadSessionOptions = {}): SessionLogView {
    if (this.storage) {
      const text = this.storage.readText(sessionId)
      if (text === null) {
        return {
          turns: [],
          branched: false,
          formatVersion: SESSION_FORMAT_VERSION,
          damagedLines: 0,
        }
      }
      return parseSessionLogText(text, options)
    }
    return readSessionLogView(this.pathFor(sessionId), options)
  }

  /**
   * 追加一条事件。
   *
   * 新会话先写入 header，让磁盘上第一行就是格式版本；老会话不回溯补写，
   * 否则要么在末尾插一条中段 header（读取侧会当损坏行忽略），要么重写整份大文件。
   */
  private append(sessionId: string, event: SessionEvent): void {
    if (this.storage) {
      this.storage.appendEvent(sessionId, event)
    } else {
      const path = this.pathFor(sessionId)
      mkdirSync(dirname(path), { recursive: true })
      this.ensureHeader(path)
      appendFileSync(path, `${JSON.stringify(event)}\n`, 'utf8')
      this.updateLastRunCache(sessionId, event, path)
    }
    for (const listener of [...this.appendListeners]) {
      try {
        listener(sessionId)
      } catch {
        // 派生缓存失效通知失败不影响日志本身。
      }
    }
  }

  private lastRunCacheEnabled(): boolean {
    return process.env.NIOMA_LAST_RUN_CACHE !== 'off'
  }

  private lastRunCachePathFor(sessionId: string): string {
    return join(this.sessionsDir, sessionId, 'last-run-cache.json')
  }

  /**
   * 追加事件后增量维护最后轮次缓存。没有可用缓存时不在写入路径重建（避免
   * 写路径整份读日志），留给下次启动读取回退完整解析时生成。任何失败都只
   * 影响派生缓存，不能影响会话日志本身。
   */
  private updateLastRunCache(sessionId: string, event: SessionEvent, path: string): void {
    try {
      const cachePath = this.lastRunCachePathFor(sessionId)
      const pending = this.pendingLastRunCaches.get(sessionId)
      const cached = pending ?? readLastRunCache(cachePath)
      if (!cached) return
      const outcome = applyLastRunEvent(cached, event)
      if (outcome === 'dirty') {
        this.pendingLastRunCaches.delete(sessionId)
        try {
          unlinkSync(cachePath)
        } catch {
          // 缓存文件可能已被并发删除或替换。
        }
        return
      }
      const stat = statSync(path)
      const next: LastRunCacheEntry = {
        ...cached,
        logSize: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: typeof stat.ino === 'number' ? stat.ino : 0,
      }
      if (pending) {
        // 尚未刷盘的缓存只更新内存，等 flushLastRunCaches() 一次写入。
        this.pendingLastRunCaches.set(sessionId, next)
      } else {
        writeLastRunCache(cachePath, next)
      }
    } catch {
      // 派生缓存维护失败不影响日志写入；下次启动读取会自动回退重建。
    }
  }

  /** 文件不存在或为空时写入当前格式版本，已有内容一律不动。 */
  private ensureHeader(path: string): void {
    if (existsSync(path) && statSync(path).size > 0) return
    const header: SessionLogHeader = {
      type: 'session/header',
      formatVersion: SESSION_FORMAT_VERSION,
      createdAt: Date.now(),
    }
    writeFileSync(path, `${JSON.stringify(header)}\n`, 'utf8')
  }

  private pathFor(sessionId: string): string {
    return join(this.sessionsDir, sessionId, 'events.jsonl')
  }

  /**
   * Directory holding one session's files (log, reasoning sidecars, uploads,
   * generated output). Exposed so the fork service copies from the same root
   * this log writes to instead of recomputing it.
   */
  dirFor(sessionId: string): string {
    if (this.storage) return this.storage.dirFor(sessionId)
    return join(this.sessionsDir, sessionId)
  }

  /** 释放某会话的存储句柄（删除会话 / 项目关闭）；明文实现无操作。 */
  releaseSession(sessionId: string): { released: boolean; error?: string } {
    return this.storage?.releaseSession?.(sessionId) ?? { released: false }
  }

  /** 显式删除该会话的日志与存在性标记（普通删会话保留日志，不走这里）。 */
  deleteSession(sessionId: string): void {
    if (!this.storage?.deleteSession) return
    this.storage.deleteSession(sessionId)
  }

  /**
   * 严格读取原始事件：损坏行不静默丢弃，返回明确状态供备份校验使用。
   * missing 表示该会话从未写入事件日志（与空数组区分）。
   */
  readRawEventsStrict(
    sessionId: string,
  ):
    | { kind: 'ok'; events: Array<Record<string, unknown>> }
    | { kind: 'missing' }
    | { kind: 'damaged'; damagedLines: number[]; totalLines: number } {
    let text: string | null
    if (this.storage) {
      text = this.storage.readText(sessionId)
    } else {
      const path = this.pathFor(sessionId)
      if (!existsSync(path)) return { kind: 'missing' }
      text = readFileSync(path, 'utf8')
    }
    if (text === null) return { kind: 'missing' }
    const events: Array<Record<string, unknown>> = []
    const damagedLines: number[] = []
    let lineNo = 0
    for (const line of text.split('\n')) {
      lineNo += 1
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          events.push(parsed as Record<string, unknown>)
        } else {
          damagedLines.push(lineNo)
        }
      } catch {
        damagedLines.push(lineNo)
      }
    }
    if (damagedLines.length > 0) return { kind: 'damaged', damagedLines, totalLines: lineNo }
    return { kind: 'ok', events }
  }

  /** 列出该会话已持久化的思考旁路 turnId（备份/恢复用）。 */
  listThinkingTurnIds(sessionId: string): string[] {
    if (this.storage?.listThinkingTurnIds) return this.storage.listThinkingTurnIds(sessionId)
    const dir = join(this.sessionsDir, sessionId, 'thinking')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .map((name) => name.slice(0, -3))
      .sort()
  }

  /** 恢复时原样写回思考旁路（不重新生成、不截断）。 */
  appendThinkingForRecovery(sessionId: string, turnId: string, text: string): void {
    if (this.storage) {
      this.storage.writeThinking(sessionId, turnId, text)
      return
    }
    const path = this.thinkingPathFor(sessionId, turnId)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, 'utf8')
  }

  /**
   * 读取会话日志的原始事件对象列表（存储实现透明；不含损坏行）。
   * 仅用于分叉复制等需要原样搬运事件的显式管理操作，不作为常规读取路径。
   */
  readRawEvents(sessionId: string): Array<Record<string, unknown>> | null {
    if (this.storage) {
      const text = this.storage.readText(sessionId)
      if (text === null) return null
      const events: Array<Record<string, unknown>> = []
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            events.push(parsed as Record<string, unknown>)
          }
        } catch {
          // 损坏行不搬运（与明文分叉读取口径一致）
        }
      }
      return events
    }
    const path = this.pathFor(sessionId)
    if (!existsSync(path)) return null
    const events: Array<Record<string, unknown>> = []
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          events.push(parsed as Record<string, unknown>)
        }
      } catch {
        // 单行损坏不影响其余事件搬运
      }
    }
    return events
  }

  /**
   * 把一批事件写入一个新建会话（分叉专用）：明文写 header + 事件行；
   * 加密存储按事件逐条加密追加（其内部自动写入 header 记录）。
   */
  appendRawEvents(sessionId: string, events: Array<Record<string, unknown>>): void {
    const filtered = events.filter((event) => event.type !== 'session/header')
    if (this.storage) {
      for (const event of filtered) this.storage.appendEvent(sessionId, event)
      return
    }
    const path = this.pathFor(sessionId)
    mkdirSync(dirname(path), { recursive: true })
    const header: SessionLogHeader = {
      type: 'session/header',
      formatVersion: SESSION_FORMAT_VERSION,
      createdAt: Date.now(),
    }
    writeFileSync(
      path,
      `${JSON.stringify(header)}\n${filtered.map((event) => `${JSON.stringify(event)}\n`).join('')}`,
      'utf8',
    )
  }

  /** 把源会话若干轮次的思考旁路复制到新会话（明文/加密存储透明）。 */
  copyThinkingTo(sourceSessionId: string, targetSessionId: string, turnIds: Iterable<string>): number {
    let copied = 0
    for (const turnId of turnIds) {
      const thinking = this.readThinking(sourceSessionId, turnId)
      if (!thinking?.text) continue
      this.appendThinking(targetSessionId, turnId, thinking.text)
      copied += 1
    }
    return copied
  }

  /** 应用退出时释放所有存储句柄并返回诊断（不吞掉 flush/close 失败）。 */
  closeStorage(): { released: number; errors: string[] } {
    const closable = this.storage as unknown as
      | { close?: () => { released: number; errors: string[] } }
      | undefined
    if (closable?.close) return closable.close()
    return { released: 0, errors: [] }
  }

  /** Reasoning sidecar: one file per turn, named by the turn id. */
  private thinkingPathFor(sessionId: string, turnId: string): string {
    return join(this.sessionsDir, sessionId, 'thinking', `${turnId}.md`)
  }
}
