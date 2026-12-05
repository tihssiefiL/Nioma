import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  ChangedFile,
  ChannelPublic,
  FileNode,
  ToolStep,
  Usage,
} from '@nioma/protocol'
import {
  getSessionChat,
  pushRuntimeEvent,
  updateSessionChat,
  type ChatMessage,
  type ChatStatus,
} from '../atoms/chat-atoms'
import { activeChatAtom } from '../atoms/active-chat'
import {
  appendUserTurn,
  applyHistory,
  markLoaded,
  setSendError,
  updateTurnChanges,
} from '../lib/chat-reducer'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import {
  activeSessionIdAtom,
  createSessionAtom,
  modeAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import { draftsAtom } from '../atoms/ui-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'
import {
  MAX_RUN_ATTACHMENTS,
  notifyAttachmentsChanged,
  readImageAsBase64,
  shouldCreateTextAttachment,
  subscribeAttachmentsChanged,
} from '../lib/attachments'
import {
  activeMentionQuery,
  filterMentionCandidates,
  flattenTree,
  removeMention,
  resolveMentions,
  spanningMention,
  type FlatEntry,
} from '../lib/mentions'
import { Markdown } from './Markdown'
import { getGreeting, pickTip, type WelcomeMode } from '../lib/welcome'
import { buildChangeTree, changeStats, type ChangeTreeNode } from '../lib/change-tree'
import { FileIcon } from './FileIcon'

/** 空状态引导：时段问候 + 随机小贴士 + 模式说明。 */
function ChatWelcome({ mode }: { mode: WelcomeMode }): React.JSX.Element {
  const [tip] = useState(() => pickTip(mode))
  const greeting = getGreeting(new Date().getHours())
  return (
    <div className="empty chat-empty">
      <h2 className="chat-greeting">{greeting}</h2>
      <p className="chat-tip">
        <span className="chat-tip-badge">提示</span>
        {tip}
      </p>
      <p className="muted">
        {mode === 'agent'
          ? '先在左侧导入项目目录，Agent 就能读写文件、执行命令。'
          : 'Chat 模式不读写文件，适合问答与讨论。'}
      </p>
    </div>
  )
}

function CopyIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </svg>
  )
}

function CheckIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M4 12.5 9.5 18 20 6" />
    </svg>
  )
}

function AlertIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v6" />
      <path d="M12 16.5v.5" />
    </svg>
  )
}

function statusLabel(status: ChatStatus): string {
  switch (status) {
    case 'done':
      return '完成'
    case 'stopped':
      return '已停止'
    case 'failed':
      return '失败'
    default:
      return ''
  }
}

function toolStatusLabel(status: ToolStep['status']): string {
  switch (status) {
    case 'ok':
      return '完成'
    case 'error':
      return '出错'
    default:
      return '执行中'
  }
}

function toolInputSummary(step: ToolStep): string {
  const input = step.input
  if (typeof input !== 'object' || input === null) return ''
  const record = input as Record<string, unknown>
  if (typeof record.command === 'string') return record.command
  if (typeof record.path === 'string') {
    const extra =
      typeof record.bytes === 'number'
        ? ` · ${record.bytes}B`
        : typeof record.edits === 'number'
          ? ` · ${record.edits} 处`
          : typeof record.pattern === 'string'
            ? ` · ${record.pattern}`
            : ''
    return `${record.path}${extra}`
  }
  if (typeof record.pattern === 'string') return record.pattern
  return Object.entries(record)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ')
}

function ChangeDiff({ file }: { file: ChangedFile }): React.JSX.Element {
  if (!file.diff) {
    return <p className="change-diff-empty">该历史改动只记录了行数，未保存详细 diff。</p>
  }

  const lines = file.diff.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return (
    <pre className="change-diff" aria-label={`${file.path} 的改动内容`}>
      {lines.map((line, index) => {
        const kind =
          line.startsWith('@@') ||
          line.startsWith('---') ||
          line.startsWith('+++') ||
          line.startsWith('Index:') ||
          line.startsWith('===') ||
          line.startsWith('\\')
            ? 'meta'
            : line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'del'
                : 'context'
        return (
          <span key={index} className={`change-diff-line ${kind}`}>
            {line || ' '}
            {'\n'}
          </span>
        )
      })}
      {file.diffTruncated ? (
        <span className="change-diff-line meta">详细 diff 过长，仅显示前 256KB。{'\n'}</span>
      ) : null}
    </pre>
  )
}

export function ChangeItems({
  turnId,
  changes,
  reverting,
  disabled,
  onRevert,
  rootPath,
}: {
  turnId: string
  changes: ChangedFile[]
  reverting: string | null
  disabled: boolean
  onRevert: (turnId: string, path: string) => void
  /** 项目根目录，用于把绝对改动路径相对化后按父文件夹聚合。 */
  rootPath?: string
}): React.JSX.Element {
  const [expandedPath, setExpandedPath] = useState<string | null>(null)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set())
  const tree = useMemo(() => buildChangeTree(changes, rootPath), [changes, rootPath])

  function statusOf(file: ChangedFile): { label: string; cls: string } {
    if (file.isNew) return { label: '新增', cls: 'change-status-new' }
    if (file.added === 0 && file.removed > 0) return { label: '删除', cls: 'change-status-del' }
    return { label: '修改', cls: 'change-status-mod' }
  }

  function toggleDir(path: string): void {
    setCollapsedDirs((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function renderNodes(nodes: ChangeTreeNode[]): React.JSX.Element[] {
    return nodes.map((node) => {
      if (node.kind === 'dir') {
        const open = !collapsedDirs.has(node.path)
        const stats = changeStats(node.children)
        return (
          <li key={`dir:${node.path}`} className="change-dir-item">
            <button
              type="button"
              className="change-dir-line"
              aria-expanded={open}
              aria-label={`${open ? '收起' : '展开'}文件夹 ${node.name}`}
              onClick={() => toggleDir(node.path)}
            >
              <span className="change-caret" aria-hidden="true">
                {open ? '▾' : '▸'}
              </span>
              <FileIcon name={node.name} isDir open={open} />
              <span className="change-dir-name" title={node.path}>
                {node.name}
              </span>
              <span className="change-dir-stats">
                <span className="change-add">+{stats.added}</span>
                <span className="change-del">-{stats.removed}</span>
              </span>
            </button>
            {open ? (
              <ul className="changes-list change-children">{renderNodes(node.children)}</ul>
            ) : null}
          </li>
        )
      }

      const file = node.file
      const revertKey = `${turnId}:${file.path}`
      const expanded = expandedPath === file.path
      const status = statusOf(file)
      return (
        <li
          key={file.path}
          className={`change-item${expanded ? ' expanded' : ''}`}
        >
          <div className="change-line">
            <button
              type="button"
              className="change-path change-detail-toggle"
              title={file.path}
              aria-label={`${expanded ? '收起' : '查看'} ${file.path} 的改动内容`}
              aria-expanded={expanded}
              onClick={() => setExpandedPath(expanded ? null : file.path)}
            >
              <span className="change-caret" aria-hidden="true">
                {expanded ? '▾' : '▸'}
              </span>
              <FileIcon name={node.name} isDir={false} />
              <span className="change-path-label">{node.name}</span>
            </button>
            <span className="change-add">+{file.added}</span>
            <span className="change-del">-{file.removed}</span>
            <span className={`change-status ${status.cls}`}>{status.label}</span>
            {file.reverted ? (
              <span className="change-reverted">已撤销</span>
            ) : (
              <button
                type="button"
                className="change-revert"
                disabled={reverting !== null || disabled}
                onClick={() => onRevert(turnId, file.path)}
              >
                {reverting === revertKey ? '撤销中…' : '撤销'}
              </button>
            )}
          </div>
          {expanded ? <ChangeDiff file={file} /> : null}
        </li>
      )
    })
  }

  return <ul className="changes-list">{renderNodes(tree)}</ul>
}

function TurnChanges({
  turnId,
  changes,
  reverting,
  disabled,
  onRevert,
  rootPath,
}: {
  turnId?: string
  changes?: ChangedFile[]
  reverting: string | null
  disabled: boolean
  onRevert: (turnId: string, path: string) => void
  rootPath?: string
}): React.JSX.Element | null {
  if (!turnId || !changes?.length) return null
  return (
    <div className="changes message-changes" data-turn-id={turnId}>
      <div className="changes-header">本轮改动 · {changes.length} 个文件</div>
      <ChangeItems
        turnId={turnId}
        changes={changes}
        reverting={reverting}
        disabled={disabled}
        onRevert={onRevert}
        rootPath={rootPath}
      />
    </div>
  )
}

const tokenFormatter = new Intl.NumberFormat('zh-CN')

function MessageUsage({ usage }: { usage?: Usage }): React.JSX.Element | null {
  if (!usage) return null
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite
  const cacheHitRate = promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : null
  const context = usage.context
  return (
    <div className="message-usage" aria-label="本轮模型用量">
      <div>
        本轮 {tokenFormatter.format(usage.total)} tokens · 输入 {tokenFormatter.format(usage.input)} · 输出{' '}
        {tokenFormatter.format(usage.output)} · 缓存命中 {tokenFormatter.format(usage.cacheRead)}
        {cacheHitRate === null ? '' : ` (${cacheHitRate.toFixed(1)}%)`} · 缓存写{' '}
        {tokenFormatter.format(usage.cacheWrite)}
        {usage.cost ? ` · $${usage.cost.toFixed(4)}` : ''}
      </div>
      {context ? (
        <div>
          上下文 {context.tokens === null ? '未知' : tokenFormatter.format(context.tokens)} /{' '}
          {tokenFormatter.format(context.contextWindow)} · 占比{' '}
          {context.percent === null ? '未知' : `${context.percent.toFixed(1)}%`}
        </div>
      ) : null}
    </div>
  )
}

function MessageAttachments({
  attachments,
}: {
  attachments?: AttachmentInfo[]
}): React.JSX.Element | null {
  if (!attachments?.length) return null
  return (
    <div className="message-attachments" aria-label="本轮发送的附件">
      {attachments.map((attachment) => (
        <span key={attachment.id} className="message-attachment" title={attachment.name}>
          {attachment.kind === 'image' ? '图片' : '附件'} · {attachment.name}
        </span>
      ))}
    </div>
  )
}

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_STEPS: ToolStep[] = []

export function ChatView(): React.JSX.Element {
  // Per-session chat state: switching sessions renders the cached
  // conversation instantly, and background sessions keep accumulating
  // events tracked by run start/finish so nothing bleeds across panes.
  const chat = useAtomValue(activeChatAtom)
  const messages = chat?.messages ?? EMPTY_MESSAGES
  const status = chat?.status ?? 'idle'
  const error = chat?.error ?? ''
  const toolSteps = chat?.toolSteps ?? EMPTY_STEPS
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const setSessions = useSetAtom(sessionsAtom)
  const activeSession = sessions.find((session) => session.id === activeSessionId)
  const mode = useAtomValue(modeAtom)
  const createSession = useSetAtom(createSessionAtom)
  // Blocks a second send while the start-run IPC is still in flight and the
  // session status has not flipped to 'streaming' yet.
  const sendingRef = useRef(false)
  // Composer draft is kept per mode, so Agent/Chat never share half-written
  // input when the user flips the top-left switch.
  const [drafts, setDrafts] = useAtom(draftsAtom)
  const input = drafts[mode] ?? ''
  function updateInput(value: string): void {
    setDrafts((previous) => ({ ...previous, [mode]: value }))
  }

  // Selected attachments are composer drafts too, keyed by session so a
  // project/chat switch cannot leak files into another conversation.
  const [attachmentDrafts, setAttachmentDrafts] = useState<
    Record<string, AttachmentInfo[]>
  >({})
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const [attachmentError, setAttachmentError] = useState('')
  const attachmentDraftKey = activeSessionId ?? `new:${mode}`
  const pendingAttachments = attachmentDrafts[attachmentDraftKey] ?? []

  /* --- @-mention picker state (agent mode with a bound project) --- */
  const projects = useAtomValue(projectsAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const activeProject = projects.find((item) => item.id === activeProjectId) ?? null
  const mentionEnabled = mode === 'agent' && activeProject !== null
  const [fileTree, setFileTree] = useState<FileNode[]>([])
  const [mention, setMention] = useState<{ query: string; index: number } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const escapedTokenRef = useRef<string | null>(null)

  useEffect(() => {
    if (!mentionEnabled || !activeProject) {
      setFileTree([])
      return
    }

    let cancelled = false
    void window.nioma.files
      .tree(activeProject.id)
      .then((nodes) => {
        if (!cancelled) setFileTree(nodes)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [mentionEnabled, activeProject])

  const { list: flatEntries, byPath } = useMemo(() => flattenTree(fileTree), [fileTree])
  const mentionCandidates = useMemo(
    () => (mention ? filterMentionCandidates(flatEntries, mention.query) : []),
    [mention, flatEntries],
  )
  const { resolved: referenced, unknown: brokenReferences } = useMemo(
    () => resolveMentions(input, byPath),
    [input, byPath],
  )

  /** Re-evaluate the mention popup from raw text + caret position. */
  function updateFromText(text: string, caret: number): void {
    updateInput(text)
    const query = activeMentionQuery(text, caret)
    if (query === null || !mentionEnabled) {
      setMention(null)
      escapedTokenRef.current = null
      return
    }
    // A token dismissed with Escape stays closed until its text changes.
    if (escapedTokenRef.current === query && query !== '') return
    setMention({ query, index: 0 })
  }

  function selectMention(entry: FlatEntry): void {
    const element = textareaRef.current
    const caret = element?.selectionStart ?? input.length
    const span = spanningMention(input, caret)
    if (!span) return

    const at = span.at
    const next = `${input.slice(0, at)}@${entry.path} ${input.slice(caret)}`
    const nextCaret = at + entry.path.length + 2
    updateInput(next)
    setMention(null)
    escapedTokenRef.current = null

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (node) {
        node.focus()
        node.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  function dropReference(path: string): void {
    updateFromText(removeMention(input, path), 0)
  }

  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  const [channelSaving, setChannelSaving] = useState(false)
  const selectedChannel = activeSession?.channelId
    ? channels?.find((channel) => channel.id === activeSession.channelId)
    : channels?.[0]
  const [reverting, setReverting] = useState<string | null>(null)
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | null>(null)
  const copyTimer = useRef<number | null>(null)
  const stepsOpen = chat?.stepsOpen ?? true
  const scrollRef = useRef<HTMLDivElement>(null)
  const followOutputRef = useRef(true)
  const [showJump, setShowJump] = useState(false)

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  useEffect(() => {
    let cancelled = false
    void window.nioma.channels
      .list()
      .then((list) => {
        if (!cancelled) setChannels(list)
      })
      .catch(() => {
        if (!cancelled) setChannels([])
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId])

  // History backfill: only for sessions whose cache is not yet the full
  // picture (first open after launch). applyHistory merges persisted turns
  // with whatever live state already accumulated; it never wipes live turns.
  useEffect(() => {
    if (!activeSessionId) return
    if (getSessionChat(activeSessionId)?.loaded) return
    void window.nioma.session
      .history(activeSessionId)
      .then((turns) => {
        updateSessionChat(activeSessionId, (state) => applyHistory(state, turns))
      })
      .catch(() => {
        // Unreachable log: unlock the pane so it doesn't hang on "loading".
        updateSessionChat(activeSessionId, markLoaded)
      })
  }, [activeSessionId])

  // Every runtime event carries its sessionId now; route each one into the
  // owning session's cache, visible or not. Whichever pane is on screen only
  // ever renders its own session's state.
  useEffect(() => subscribeAgentEvents(pushRuntimeEvent), [])

  function scrollToLatest(): void {
    followOutputRef.current = true
    setShowJump(false)
    const element = scrollRef.current
    if (element) element.scrollTop = element.scrollHeight
  }

  function handleScroll(): void {
    const element = scrollRef.current
    if (!element) return
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= 80
    followOutputRef.current = nearBottom
    setShowJump(!nearBottom)
  }

  useEffect(() => {
    followOutputRef.current = true
    setShowJump(false)
    const frame = requestAnimationFrame(() => {
      const element = scrollRef.current
      if (element) element.scrollTop = element.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [activeSessionId])

  useEffect(() => {
    const element = scrollRef.current
    // Streaming is allowed to follow only while the reader is already near
    // the bottom. Scrolling up pins the reading position until explicitly
    // returning to the latest output.
    if (element && followOutputRef.current) element.scrollTop = element.scrollHeight
  }, [messages, toolSteps])

  async function copyMessage(message: ChatMessage): Promise<void> {
    let ok = true
    try {
      await window.nioma.clipboard.write(message.text)
    } catch {
      ok = false
    }
    setCopied({ id: message.id, ok })
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(null), 1500)
  }

  async function changeChannel(channelId: string): Promise<void> {
    if (!activeSessionId || channelSaving || channelId === selectedChannel?.id) return
    setChannelSaving(true)
    try {
      const updated = await window.nioma.session.setChannel(activeSessionId, channelId)
      setSessions((current) =>
        current.some((session) => session.id === updated.id)
          ? current.map((session) => (session.id === updated.id ? updated : session))
          : [updated, ...current],
      )
    } catch (cause) {
      updateSessionChat(activeSessionId, (state) => ({
        ...state,
        error: cause instanceof Error ? cause.message : '切换模型渠道失败',
      }))
    } finally {
      setChannelSaving(false)
    }
  }

  async function ensureSession(): Promise<string | null> {
    if (activeSessionId) return activeSessionId
    const created = await createSession()
    return created?.id ?? null
  }

  function recordAttachments(sessionId: string, items: AttachmentInfo[]): void {
    if (items.length === 0) return
    const existing = attachmentDrafts[sessionId] ?? []
    const seen = new Set(existing.map((item) => item.id))
    const unique = items.filter((item) => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    const accepted = unique.slice(0, Math.max(0, MAX_RUN_ATTACHMENTS - existing.length))
    if (accepted.length < unique.length) {
      setAttachmentError(`每轮最多发送 ${MAX_RUN_ATTACHMENTS} 个附件；多余文件已保留在「对话文件」中。`)
    }
    if (accepted.length === 0) return
    setAttachmentDrafts((previous) => ({
      ...previous,
      [sessionId]: [...(previous[sessionId] ?? []), ...accepted],
    }))
    notifyAttachmentsChanged(sessionId)
  }

  useEffect(
    () =>
      subscribeAttachmentsChanged(null, ({ sessionId, items }) => {
        if (items?.length) recordAttachments(sessionId, items)
      }),
    [attachmentDrafts],
  )

  async function pickAttachments(): Promise<void> {
    if (attachmentBusy || status === 'streaming') return
    setAttachmentBusy(true)
    setAttachmentError('')
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      recordAttachments(sessionId, await window.nioma.attachments.pick(sessionId))
    } catch (cause) {
      setAttachmentError(cause instanceof Error ? cause.message : '添加附件失败')
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function pasteTextAttachment(text: string): Promise<void> {
    if (attachmentBusy || status === 'streaming') return
    setAttachmentBusy(true)
    setAttachmentError('')
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      const attachment = await window.nioma.attachments.createText(sessionId, text)
      recordAttachments(sessionId, [attachment])
    } catch (cause) {
      setAttachmentError(cause instanceof Error ? cause.message : '保存粘贴文本失败')
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function pasteImageAttachments(files: File[]): Promise<void> {
    if (attachmentBusy || status === 'streaming' || files.length === 0) return
    setAttachmentBusy(true)
    setAttachmentError('')
    const created: AttachmentInfo[] = []
    let targetSessionId: string | null = null
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      targetSessionId = sessionId
      // Sequential writes keep attachments.json read-modify-write atomic at
      // the service level; parallel IPC calls could otherwise lose metadata.
      for (const file of files) {
        const data = await readImageAsBase64(file)
        created.push(
          await window.nioma.attachments.createImage(
            sessionId,
            data,
            file.name || 'pasted-image',
            file.type || undefined,
          ),
        )
      }
      recordAttachments(sessionId, created)
    } catch (cause) {
      // Preserve any images already imported before a later file failed.
      if (created.length > 0 && targetSessionId) {
        recordAttachments(targetSessionId, created)
      }
      setAttachmentError(cause instanceof Error ? cause.message : '保存粘贴图片失败')
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function send(): Promise<void> {
    const text = input.trim()
    if (!text || attachmentBusy) return
    const references = referenced.map((entry) => entry.path)
    updateInput('')
    setMention(null)
    escapedTokenRef.current = null
    await sendText(text, references, pendingAttachments)
  }

  async function sendText(
    text: string,
    referencedPaths: string[] = [],
    attachments: AttachmentInfo[] = [],
  ): Promise<void> {
    if (!text || status === 'streaming' || sendingRef.current || attachmentBusy) return

    const sessionId = await ensureSession()
    if (!sessionId) return

    sendingRef.current = true
    followOutputRef.current = true
    setShowJump(false)
    try {
      // The runId arrives before any event can reference it, so the user
      // echo and streaming placeholder can share the turn identity from the
      // start and later events (delta/finished) latch onto it precisely.
      const { runId } = await window.nioma.agent.send(
        text,
        sessionId,
        referencedPaths,
        attachments.map((attachment) => attachment.id),
      )
      updateSessionChat(sessionId, (state) => appendUserTurn(state, text, runId, attachments))
      if (attachments.length > 0) {
        const sent = new Set(attachments.map((attachment) => attachment.id))
        setAttachmentDrafts((previous) => {
          const next = { ...previous }
          for (const key of [sessionId, `new:${mode}`]) {
            if (!next[key]) continue
            next[key] = next[key].filter((attachment) => !sent.has(attachment.id))
          }
          return next
        })
        notifyAttachmentsChanged(sessionId)
      }
    } catch (cause) {
      updateSessionChat(sessionId, (state) =>
        setSendError(state, '', cause instanceof Error ? cause.message : '发送失败'),
      )
    } finally {
      sendingRef.current = false
    }
  }

  /** Resend the user input that produced a failed/stopped assistant turn. */
  async function retry(assistantMessageId: string): Promise<void> {
    if (status === 'streaming') return
    const index = messages.findIndex((message) => message.id === assistantMessageId)
    if (index < 1) return
    const userMessage = messages[index - 1]
    if (userMessage?.role !== 'user' || !userMessage.text) return
    // Re-resolve @mentions against the current tree so a renamed file
    // surfaces as a broken chip instead of silently vanishing.
    const { resolved } = resolveMentions(userMessage.text, byPath)
    await sendText(
      userMessage.text,
      resolved.map((entry) => entry.path),
      userMessage.attachments ?? [],
    )
  }

  async function stop(): Promise<void> {
    if (status !== 'streaming') return
    try {
      await window.nioma.agent.stop()
    } catch {
      // Runtime may already be idle.
    }
  }

  async function revert(turnId: string, path: string): Promise<void> {
    if (reverting || !activeSessionId) return
    const revertKey = `${turnId}:${path}`
    setReverting(revertKey)
    try {
      const result = await window.nioma.session.revert(activeSessionId, turnId, path)
      updateSessionChat(activeSessionId, (state) => updateTurnChanges(state, turnId, result.changes))
    } catch (cause) {
      updateSessionChat(activeSessionId, (state) => ({
        ...state,
        error: cause instanceof Error ? cause.message : '撤销失败',
      }))
    } finally {
      setReverting(null)
    }
  }

  return (
    <section
      className="chat"
      data-state={messages
        .map((message) => `${message.role}:${message.text.length}:${message.status ?? 'none'}`)
        .join(',')}
    >
      <header className="chat-header">
        <div className="chat-heading">
          <h1>对话</h1>
          <p className="muted">
            {channels === null
              ? '正在加载模型渠道…'
              : selectedChannel
                ? `${selectedChannel.label} · ${selectedChannel.modelId} · ${
                    mode === 'agent' ? '文件与命令工具已启用' : '纯对话，不执行文件与命令'
                  }`
                : activeSession?.channelId
                  ? '原模型渠道已不可用，请重新选择'
                  : '尚未配置模型渠道'}
          </p>
        </div>
        <div className="channel-control">
          <select
            className="channel-switch"
            aria-label="当前会话模型渠道"
            value={selectedChannel?.id ?? ''}
            disabled={!activeSessionId || channelSaving || !channels?.length}
            onChange={(event) => void changeChannel(event.target.value)}
            title={activeSessionId ? '切换后从下一轮消息生效' : '发送首条消息创建会话后可切换渠道'}
          >
            {!selectedChannel ? <option value="">请选择模型渠道</option> : null}
            {channels?.map((channel) => (
              <option key={channel.id} value={channel.id}>
                {channel.label} · {channel.modelId}
              </option>
            ))}
          </select>
          <span>切换后从下一轮生效</span>
        </div>
      </header>

      {channels !== null && !selectedChannel ? (
        <div className="alert error">
          {activeSession?.channelId
            ? '当前会话绑定的渠道已被删除，请在对话顶部重新选择。'
            : '请先在「设置 → 模型配置」添加渠道并填入 API Key。'}
        </div>
      ) : null}

      <div className="messages-wrap">
        <div className="messages" ref={scrollRef} onScroll={handleScroll}>
        {messages.length === 0 ? (
          activeSessionId && (!chat || !chat.loaded) ? (
            // First open after launch while the log is still being read;
            // never show the "send a message" empty state here — that is
            // exactly what flashed over real conversations on switching.
            <div className="empty">
              <p>正在加载会话…</p>
            </div>
          ) : (
            <ChatWelcome key={mode} mode={mode} />
          )
        ) : (
          messages.map((message) => (
            <article key={message.id} className={`message ${message.role}`}>
              <div className="message-role">{message.role === 'user' ? '你' : 'Nioma'}</div>
              <div className={`message-text${message.role === 'assistant' ? ' markdown' : ''}`}>
                {message.role === 'assistant' ? (
                  message.text ? (
                    <Markdown text={message.text} />
                  ) : message.status === 'streaming' ? (
                    '思考中…'
                  ) : (
                    ''
                  )
                ) : (
                  message.text
                )}
              </div>
              <MessageAttachments attachments={message.attachments} />
              <TurnChanges
                turnId={message.turnId}
                changes={message.changes}
                reverting={reverting}
                disabled={status === 'streaming'}
                onRevert={(turnId, path) => void revert(turnId, path)}
                rootPath={activeProject?.root}
              />
              {message.role === 'assistant' ? <MessageUsage usage={message.usage} /> : null}
              <div className="message-foot">
                {message.role === 'assistant' && message.status && message.status !== 'streaming' ? (
                  <div className={`message-status ${message.status}`}>
                    {statusLabel(message.status)}
                    {message.status === 'failed' || message.status === 'stopped' ? (
                      <button
                        type="button"
                        className="ghost message-retry"
                        disabled={status === 'streaming'}
                        onClick={() => void retry(message.id)}
                        title="重新发送这一轮的输入"
                      >
                        重试
                      </button>
                    ) : null}
                  </div>
                ) : null}
                <button
                  type="button"
                  className="ghost message-copy"
                  disabled={message.status === 'streaming'}
                  onClick={() => void copyMessage(message)}
                  aria-label={copied?.id === message.id ? (copied.ok ? '已复制' : '复制失败') : '复制'}
                  title={copied?.id === message.id ? (copied.ok ? '已复制' : '复制失败') : '复制这条消息全文'}
                >
                  {copied?.id === message.id ? (copied.ok ? <CheckIcon /> : <AlertIcon />) : <CopyIcon />}
                </button>
              </div>
            </article>
          ))
        )}

        {toolSteps.length > 0 ? (
          <div className="steps">
            <button
              type="button"
              className="steps-header"
              onClick={() => {
                if (!activeSessionId) return
                updateSessionChat(activeSessionId, (state) => ({
                  ...state,
                  stepsOpen: !state.stepsOpen,
                })
              )
              }}
            >
              <span className="steps-caret">{stepsOpen ? '▾' : '▸'}</span>
              工具过程 · {toolSteps.length} 步
              {toolSteps.some((step) => step.status === 'running') ? (
                <span className="steps-running">执行中</span>
              ) : null}
            </button>
            {stepsOpen ? (
              <ol className="steps-list">
                {toolSteps.map((step) => (
                  <li key={step.id} className={`step-item ${step.status}`}>
                    <div className="step-line">
                      <span className="step-name">{step.name}</span>
                      <span className="step-input" title={toolInputSummary(step)}>
                        {toolInputSummary(step)}
                      </span>
                      <span className={`step-status ${step.status}`}>
                        {toolStatusLabel(step.status)}
                      </span>
                      {typeof step.durationMs === 'number' ? (
                        <span className="step-duration">{step.durationMs}ms</span>
                      ) : null}
                    </div>
                    {step.output ? (
                      <pre className="step-output">{step.output}</pre>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : null}
          </div>
        ) : null}

        </div>
        {showJump ? (
          <button type="button" className="jump-latest" onClick={scrollToLatest}>
            ↓ 回到最新
          </button>
        ) : null}
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <div className="composer">
        {pendingAttachments.length > 0 || attachmentBusy ? (
          <div className="attachment-chips" aria-label="本轮待发送附件">
            {pendingAttachments.map((attachment) => (
              <span key={attachment.id} className="attachment-chip" title={attachment.name}>
                <span>
                  {attachment.kind === 'image' ? '图片' : '附件'} · {attachment.name}
                </span>
                <button
                  type="button"
                  aria-label={`从本轮移除附件：${attachment.name}`}
                  title="仅从本轮移除，不删除对话文件"
                  onClick={() =>
                    setAttachmentDrafts((previous) => ({
                      ...previous,
                      [attachmentDraftKey]: (previous[attachmentDraftKey] ?? []).filter(
                        (item) => item.id !== attachment.id,
                      ),
                    }))
                  }
                >
                  ×
                </button>
              </span>
            ))}
            {attachmentBusy ? <span className="attachment-busy">正在保存附件…</span> : null}
          </div>
        ) : null}

        {mentionEnabled && (referenced.length > 0 || brokenReferences.length > 0) ? (
          <div className="reference-chips" aria-label="本轮引用的文件">
            {referenced.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className={`reference-chip${entry.type === 'dir' ? ' dir' : ''}`}
                title="从本轮引用中移除"
                onClick={() => dropReference(entry.path)}
              >
                @{entry.path} ×
              </button>
            ))}
            {brokenReferences.map((path) => (
              <button
                key={path}
                type="button"
                className="reference-chip broken"
                title="该路径在当前项目中不存在，点击移除"
                onClick={() => dropReference(path)}
              >
                @{path} ×
              </button>
            ))}
          </div>
        ) : null}

        {mention && mentionCandidates.length > 0 ? (
          <div className="mention-pop" role="listbox" aria-label="引用项目文件">
            {mentionCandidates.map((entry, index) => (
              <button
                key={`${entry.type}:${entry.path}`}
                type="button"
                role="option"
                aria-selected={index === mention.index}
                className={`mention-option${index === mention.index ? ' active' : ''}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  selectMention(entry)
                }}
                onMouseEnter={() => setMention({ ...mention, index })}
              >
                <span className="mention-icon">{entry.type === 'dir' ? '▸' : '·'}</span>
                {entry.path}
              </button>
            ))}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          value={input}
          onChange={(event) => updateFromText(event.target.value, event.target.selectionStart ?? 0)}
          onKeyDown={(event) => {
            if (mention && mentionCandidates.length > 0) {
              const count = mentionCandidates.length
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setMention({ ...mention, index: (mention.index + 1) % count })
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setMention({ ...mention, index: (mention.index - 1 + count) % count })
                return
              }
              if (event.key === 'Enter' || event.key === 'Tab') {
                event.preventDefault()
                selectMention(mentionCandidates[mention.index] as FlatEntry)
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                escapedTokenRef.current = mention.query
                setMention(null)
                return
              }
            }

            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
          onBlur={() => setMention(null)}
          onPaste={(event) => {
            const images = Array.from(event.clipboardData.files).filter((file) =>
              file.type.startsWith('image/'),
            )
            if (images.length > 0) {
              event.preventDefault()
              void pasteImageAttachments(images)
              return
            }
            const text = event.clipboardData.getData('text/plain')
            if (shouldCreateTextAttachment(text)) {
              event.preventDefault()
              void pasteTextAttachment(text)
            }
          }}
          onClick={(event) => updateFromText(input, event.currentTarget.selectionStart ?? 0)}
          placeholder={
            mentionEnabled
              ? '输入任务，Enter 发送，Shift+Enter 换行，@ 引用项目文件'
              : '输入任务，Enter 发送，Shift+Enter 换行'
          }
          rows={3}
        />
        <div className="composer-actions">
          <button
            type="button"
            className="ghost attachment-pick"
            disabled={status === 'streaming' || attachmentBusy}
            onClick={() => void pickAttachments()}
            title="选择文件作为本轮附件；也可直接粘贴图片或大段文本"
          >
            {attachmentBusy ? '处理中…' : '添加附件'}
          </button>
          {status === 'streaming' ? (
            <button type="button" onClick={() => void stop()} title="停止 (Esc)">
              停止
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              onClick={() => void send()}
              disabled={!input.trim() || !selectedChannel || attachmentBusy}
            >
              发送
            </button>
          )}
        </div>
        {attachmentError ? <div className="alert error attachment-error">{attachmentError}</div> : null}
      </div>
    </section>
  )
}
