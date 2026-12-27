import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import {
  ERROR_CODES,
  describeError,
  type AttachmentInfo,
  type SessionForkInput,
  type SessionInfo,
  type TurnRecord,
} from '@nioma/protocol'
import type { ProjectSessionStore } from './project-session-store'
import type { SessionLog } from './session-log'
import { assertWorkspaceActive, workspaceRootOf } from './workspace-authorization'

/**
 * The slice of the runtime a fork needs. Kept as an interface so tests can fork
 * without booting Electron's utility process.
 */
export interface ForkRuntime {
  getState(): Promise<{ status: string }>
  forkSession(input: {
    sessionId: string
    targetSessionId: string
    leafId?: string
    beforeIndex?: number
    cwd?: string
  }): Promise<{ file?: string; transcript?: 'encrypted' }>
}

export interface ForkDeps {
  store: ProjectSessionStore
  sessionLog: SessionLog
  runtime: ForkRuntime
  /** Injectable id generator; tests pin it, production uses a UUID. */
  newId?: () => string
  /** 加密模式：由 AttachmentService 把保留轮次引用到的附件密文重新加密到目标会话。 */
  copyAttachments?: (sourceSessionId: string, targetSessionId: string, usedIds: Set<string>) => void
}

/** Event rows a fork carries over; anything else stays with the source. */
const FORKABLE_EVENTS = new Set(['turn/start', 'turn/end', 'turn/revert'])

/**
 * Copy one conversation up to a turn into a brand-new session.
 *
 * Two stores move together and neither is optional:
 *
 * - **Pi's transcript** is split in the runtime process (the main process does
 *   not load Pi), and lands in the new session's own `pi/` directory;
 * - **Nioma's turn log** plus its sidecars (reasoning, uploads, generated files,
 *   attachment metadata) are copied here, because the UI, the change list and
 *   revert all read from them.
 *
 * The source session is never touched. Files on disk are *not* forked: both
 * sessions keep pointing at the same project root, so this is a conversation
 * fork, not a workspace fork.
 */
export async function forkSession(
  deps: ForkDeps,
  input: SessionForkInput,
): Promise<SessionInfo> {
  const { store, sessionLog, runtime } = deps
  const parent = store.getSession(input.sessionId)
  if (!parent) throw new Error('会话不存在，请刷新会话列表')

  const turns = sessionLog.readTurns(parent.id)
  if (turns.length === 0) throw new Error(describeError('FORK_NO_TRANSCRIPT'))

  const forkIndex = input.fromTurnId
    ? turns.findIndex((turn) => turn.id === input.fromTurnId)
    : turns.length - 1
  if (forkIndex < 0) throw new Error(describeError('FORK_TARGET_MISSING', '该轮次不在会话记录里'))

  const kept = turns.slice(0, forkIndex + 1)
  // Only a named turn needs an explicit anchor: a clone follows the transcript's
  // current leaf, so a compaction that happened after the last turn stays part
  // of "the conversation as it is now".
  const leafId = input.fromTurnId ? kept[kept.length - 1]?.piLeafId : undefined

  // A running turn is appending to the very transcript being read; a compaction
  // is rewriting it. Either would produce a torn copy.
  const state = await runtime.getState()
  if (state.status !== 'idle') throw new Error(describeError('FORK_SESSION_RUNNING'))

  const newId = (deps.newId ?? randomUUID)()
  const sourceDir = sessionLog.dirFor(parent.id)
  const targetDir = sessionLog.dirFor(newId)
  const project = parent.mode === 'agent' ? store.getProject(parent.projectId) : undefined
  if (project) assertWorkspaceActive(project, '分叉项目会话')
  // 同名分支要有序号才分得清：范围限定在同一项目、同一模式的会话里，
  // 两个项目各有一条「修复 · 分支 1」互不影响。
  const siblingTitles = store
    .listAllSessions()
    .filter((session) => session.projectId === parent.projectId && session.mode === parent.mode)
    .map((session) => session.title)

  try {
    const { file, transcript } = await runtime.forkSession({
      sessionId: parent.id,
      targetSessionId: newId,
      ...(leafId
        ? { leafId }
        : input.fromTurnId
          ? // 旧日志没有 leaf id：按“第 N 条用户消息之前”定位（Pi 每轮一条）。
            { beforeIndex: kept.length }
          : {}),
      ...(project ? { cwd: workspaceRootOf(project) } : {}),
    })
    // Turns without a transcript mean the Pi file was deleted by hand. Copying
    // the visible history anyway would produce a session whose model context is
    // empty — say so instead.
    if (!file && transcript !== 'encrypted') {
      throw new Error(describeError('FORK_NO_TRANSCRIPT', '对话记录文件已丢失'))
    }

    copySessionFiles({
      sessionLog,
      sourceSessionId: parent.id,
      targetSessionId: newId,
      sourceDir,
      targetDir,
      kept,
      ...(deps.copyAttachments ? { copyAttachments: deps.copyAttachments } : {}),
    })

    return store.createSession({
      id: newId,
      projectId: parent.projectId,
      mode: parent.mode,
      title: forkTitle(parent.title, siblingTitles),
      channelId: parent.channelId,
      modelId: parent.modelId,
      ...(parent.mcp ? { mcp: parent.mcp } : {}),
      // 通用助手的范围与工具开关跟着分叉走：否则一个关了工具的通用会话分叉后
      // 会变成「项目范围、projectId 为空」的不可执行会话。
      ...(parent.scope ? { scope: parent.scope } : {}),
      ...(parent.tools ? { tools: parent.tools } : {}),
      parentSessionId: parent.id,
      origin: 'fork',
      ...(input.fromTurnId ? { forkedFromTurnId: input.fromTurnId } : {}),
    })
  } catch (error) {
    // Half a session on disk is worse than no fork: the record was not written
    // yet, so removing the directory makes the failure invisible to the list.
    rmSync(targetDir, { recursive: true, force: true })
    if (isCodedError(error)) throw error
    throw new Error(
      describeError('FORK_COPY_FAILED', error instanceof Error ? error.message : String(error)),
    )
  }
}

/** `标题 · 分支 N` — 旁栏一眼看出是分支，同名分支靠序号区分。 */
const BRANCH_SUFFIX = /^(.*?) · 分支(?: (\d+))?$/

/**
 * 新分支的标题：`<母标题> · 分支 <序号>`。
 *
 * 序号按同项目、同模式的已有标题接着数：母标题本身不算分支，第一个分支是 1；
 * 从分支再分叉时先剥掉分支后缀再数，避免出现「标题 · 分支 1 · 分支 1」。
 * 旧版无序号的分支标题（`标题 · 分支`）当作第 1 个，新分支从它后面接着排。
 */
export function forkTitle(title: string, siblingTitles: Iterable<string> = []): string {
  const base = branchBase(title.trim() || '会话')
  let max = 0
  for (const sibling of siblingTitles) {
    const number = branchNumber(base, sibling.trim())
    if (number !== null && number > max) max = number
  }
  return `${base} · 分支 ${max + 1}`
}

/** 剥掉尾部的「· 分支 [N]」得到母标题；没有该后缀就是标题本身。 */
function branchBase(title: string): string {
  const match = BRANCH_SUFFIX.exec(title)
  const base = match?.[1]?.trim()
  return base ? base : title
}

/** 这条标题是否是 `base` 的分支，是则返回它的序号（无序号的老分支记 1）。 */
function branchNumber(base: string, title: string): number | null {
  const match = BRANCH_SUFFIX.exec(title)
  if (!match || match[1]?.trim() !== base) return null
  const parsed = match[2] === undefined ? 1 : Number.parseInt(match[2], 10)
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1
}

/** Already carries a stable Nioma `CODE:` prefix; wrapping it again would nest codes. */
function isCodedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const match = /^([A-Z][A-Z0-9_]+): /.exec(error.message)
  return match?.[1] !== undefined && match[1] in ERROR_CODES
}

/**
 * Copy the parts of a session directory that the UI and revert depend on.
 *
 * Everything here is addressed by session id somewhere else in the app (tool
 * grants point at `sessions/<id>/generated`, previews at `uploads/<id>-name`),
 * so the fork has to own its own copies instead of referencing the parent's.
 */
function copySessionFiles(args: {
  sessionLog: SessionLog
  sourceSessionId: string
  targetSessionId: string
  sourceDir: string
  targetDir: string
  kept: TurnRecord[]
  copyAttachments?: (sourceSessionId: string, targetSessionId: string, usedIds: Set<string>) => void
}): void {
  const { sessionLog, sourceSessionId, targetSessionId, sourceDir, targetDir, kept } = args
  const keptIds = new Set(kept.map((turn) => turn.id))
  // 事件日志走 SessionLog 抽象：明文写 events.jsonl，加密模式写加密追加日志，
  // 不再在加密实验目录下生成明文 events.jsonl / thinking 目录。
  copyEventLog(sessionLog, sourceSessionId, targetSessionId, keptIds, sourceDir, targetDir)
  sessionLog.copyThinkingTo(sourceSessionId, targetSessionId, keptIds)
  copyGenerated(sourceDir, targetDir, kept)
  if (args.copyAttachments) {
    const usedIds = new Set<string>()
    for (const turn of kept) {
      for (const attachment of turn.attachments ?? []) usedIds.add(attachment.id)
    }
    if (usedIds.size > 0) args.copyAttachments(sourceSessionId, targetSessionId, usedIds)
  } else {
    copyAttachments(sourceDir, targetDir, kept)
  }
  mkdirSync(targetDir, { recursive: true })
}

/** The append-only turn log, filtered to the kept turns. */
function copyEventLog(
  sessionLog: SessionLog,
  sourceSessionId: string,
  targetSessionId: string,
  keptIds: Set<string>,
  sourceDir: string,
  targetDir: string,
): void {
  const rawEvents = sessionLog.readRawEvents(sourceSessionId)
  if (!rawEvents) return
  const sourceGenerated = join(sourceDir, 'generated')
  const targetGenerated = join(targetDir, 'generated')
  const kept: Array<Record<string, unknown>> = []
  for (const event of rawEvents) {
    if (typeof event.type !== 'string' || !FORKABLE_EVENTS.has(event.type)) continue
    if (typeof event.turnId !== 'string' || !keptIds.has(event.turnId)) continue
    kept.push(rewriteEventPaths(event, sourceGenerated, targetGenerated))
  }
  // 新分支自己写一份当前格式 header（appendRawEvents 在明文/加密实现里分别处理）。
  sessionLog.appendRawEvents(targetSessionId, kept)
}

/** 改动路径在源会话生成目录内时返回相对路径，否则返回 null。 */
function generatedRelative(sourceGenerated: string, filePath: string): string | null {
  if (filePath !== sourceGenerated && !filePath.startsWith(`${sourceGenerated}${sep}`)) return null
  const rel = relative(sourceGenerated, filePath)
  if (!rel || rel.startsWith('..')) return null
  return rel
}

/** 把事件里指向源会话生成目录的路径重写到新会话目录，保持分支内预览/撤销一致。 */
function rewriteEventPaths(
  input: Record<string, unknown>,
  sourceGenerated: string,
  targetGenerated: string,
): Record<string, unknown> {
  const event: { type?: unknown; changes?: unknown; deliverables?: unknown } = { ...input }
  const rewritePath = (value: unknown): unknown => {
    if (typeof value !== 'string') return value
    const rel = generatedRelative(sourceGenerated, value)
    if (!rel) return value
    return join(targetGenerated, rel)
  }

  if (event.type === 'turn/end' && Array.isArray(event.changes)) {
    event.changes = event.changes.map((raw) => {
      if (typeof raw !== 'object' || raw === null) return raw
      const change = { ...(raw as Record<string, unknown>) }
      change.path = rewritePath(change.path)
      if (typeof change.diff === 'string' && change.diff.includes(sourceGenerated)) {
        change.diff = change.diff.split(sourceGenerated).join(targetGenerated)
      }
      return change
    })
  }
  if (event.type === 'turn/end' && Array.isArray(event.deliverables)) {
    event.deliverables = event.deliverables.map((raw) => {
      if (typeof raw !== 'object' || raw === null) return raw
      const item = { ...(raw as Record<string, unknown>) }
      item.path = rewritePath(item.path)
      return item
    })
  }
  return event as Record<string, unknown>
}

/** Files the agent wrote into the session directory (previews and revert need them). */
function copyGenerated(sourceDir: string, targetDir: string, kept: TurnRecord[]): void {
  const sourceGenerated = join(sourceDir, 'generated')
  if (!existsSync(sourceGenerated)) return
  const refs = new Set<string>()
  for (const turn of kept) {
    for (const change of turn.changes) {
      const rel = generatedRelative(sourceGenerated, change.path)
      if (rel) refs.add(rel)
    }
  }
  if (refs.size === 0) return

  const targetGenerated = join(targetDir, 'generated')
  for (const rel of refs) {
    const from = join(sourceGenerated, rel)
    if (!existsSync(from)) continue
    const to = join(targetGenerated, rel)
    mkdirSync(join(to, '..'), { recursive: true })
    cpSync(from, to)
  }
}

/**
 * Uploaded files and their metadata. Only attachments the kept turns actually
 * referenced travel: later uploads belong to the branch that made them, and the
 * metadata drives the「对话文件」panel.
 */
function copyAttachments(sourceDir: string, targetDir: string, kept: TurnRecord[]): void {
  const usedIds = new Set<string>()
  for (const turn of kept) {
    for (const attachment of turn.attachments ?? []) usedIds.add(attachment.id)
  }

  const metaPath = join(sourceDir, 'attachments.json')
  if (!existsSync(metaPath) || usedIds.size === 0) return

  let items: AttachmentInfo[] = []
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { items?: unknown }
    if (Array.isArray(parsed.items)) {
      items = (parsed.items as AttachmentInfo[]).filter(
        (item) => typeof item?.id === 'string' && usedIds.has(item.id),
      )
    }
  } catch {
    // Unreadable metadata: keep the transcript, drop the attachment list.
    return
  }
  if (items.length === 0) return

  const uploadsFrom = join(sourceDir, 'uploads')
  const uploadsTo = join(targetDir, 'uploads')
  mkdirSync(uploadsTo, { recursive: true })
  for (const item of items) {
    const name = uploadFileName(uploadsFrom, item.id)
    if (!name) continue
    cpSync(join(uploadsFrom, name), join(uploadsTo, name))
  }
  writeFileSync(join(targetDir, 'attachments.json'), JSON.stringify({ version: 1, items }), 'utf8')
}

/**
 * Stored uploads are named `<id>-<safe original name>`; the id is the only
 * stable part, so match on the prefix instead of re-deriving the safe name.
 */
function uploadFileName(uploadsDir: string, id: string): string | undefined {
  if (!existsSync(uploadsDir)) return undefined
  return readdirSync(uploadsDir).find((name) => name.startsWith(`${id}-`))
}
