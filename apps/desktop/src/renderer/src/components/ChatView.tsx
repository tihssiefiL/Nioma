import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  ChangedFile,
  ChannelPublic,
  FileNode,
  ToolStep,
  TurnDeliverable,
  TurnInteraction,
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
  replaceWithHistory,
  setSendError,
  updateTurnChanges,
} from '../lib/chat-reducer'
import { Tooltip, confirm, notify } from '../ui'
import { checkDeliverables, pickChannelModel } from '@nioma/protocol'
import type { McpSessionChoice } from '@nioma/protocol'
import { isImeConfirmationKey } from '../lib/ime'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import {
  activeSessionIdAtom,
  createSessionAtom,
  draftChannelAtom,
  draftMcpAtom,
  modeAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import {
  draftsAtom,
  fileRevealAtom,
  composerReferenceAtom,
  focusTurnAtom,
  searchOpenAtom,
} from '../atoms/ui-atoms'
import { mcpSnapshotAtom, refreshMcpAtom } from '../atoms/mcp-atoms'
import { defaultMcpChoiceFor } from '../lib/mcp-choice'
import { McpSelector } from './McpSelector'
import { SessionTaskPanel } from './SessionTaskPanel'
import { composerDraftKey, persistDraft } from '../lib/composer-drafts'
import { subscribeAgentEvents } from '../lib/agent-events'
import { formatIpcError } from '../lib/ipc-error'
import { pushMessage } from '../atoms/message-atoms'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_RUN_ATTACHMENTS,
  notifyAttachmentsChanged,
  readFileAsBase64,
  shouldCreateTextAttachment,
  subscribeAttachmentsChanged,
} from '../lib/attachments'
import {
  activeMentionQuery,
  filterMentionCandidates,
  flattenTree,
  looksLikeStaleSelection,
  mergeMentionTrees,
  mentionSpans,
  removeMention,
  resolveMentions,
  spanningMention,
  stripDanglingMention,
  type FlatEntry,
} from '../lib/mentions'
import { Markdown } from './Markdown'
import { MessageAttachments, TurnDeliverables, TurnInteractions, statusLabel } from './TurnMeta'
import { ModelSelector } from './ModelSelector'
import { AttachmentChip } from './AttachmentChip'
import { AttachmentLightbox } from './AttachmentLightbox'
import { MentionPicker, type MentionPickMode } from './MentionPicker'
import { ContextMeter } from './ContextMeter'
import { getGreeting, pickTip, type WelcomeMode } from '../lib/welcome'
import { buildChangeTree, changeStats, type ChangeTreeNode } from '../lib/change-tree'
import { formatClockTime, formatDurationMs, formatRunDuration } from '../lib/relative-time'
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

/** 分叉：主干在下、上下两条叉路。与侧栏的 BranchIcon 同一个语意。 */
function ForkIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 20v-7" />
      <path d="M12 13 6.4 4.8" />
      <path d="M12 13 17.6 4.8" />
    </svg>
  )
}

/** 回退：左折箭头，语意是「把对话拨回这里」。 */
function RewindIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 10h9a5 5 0 0 1 0 10h-3" />
      <path d="M8 5.5 3.5 10 8 14.5" />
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

function AttachIcon(): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 11.5 12 19.5a4.5 4.5 0 0 1-6.4-6.4l8.4-8.4a3 3 0 0 1 4.3 4.3l-8.4 8.4a1.5 1.5 0 0 1-2.2-2.2l7.7-7.7" />
    </svg>
  )
}

function SendIcon(): React.JSX.Element {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 19V5" />
      <path d="m5.5 11.5 6.5-6.5 6.5 6.5" />
    </svg>
  )
}

function StopIcon(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2.5" />
    </svg>
  )
}

/**
 * Live clock on a streaming reply. `tick` is the pane's once-per-second
 * counter: it exists to force a re-render (a running turn must look alive),
 * while the elapsed value comes from the runtime's own start stamp so the
 * number stays right when this pane was opened mid-run.
 */
function TurnClock({ startedAt, tick }: { startedAt: number; tick: number }): React.JSX.Element {
  void tick
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  return (
    <span className="message-meta">
      执行中 <span className="message-meta-time">{formatRunDuration(seconds)}</span>
    </span>
  )
}

/**
 * Tool calls for one turn.
 *
 * Live turns read the session's in-flight step list; finished and restored
 * turns carry their own copy, so scrolling back shows what actually ran instead
 * of only the latest turn in the conversation.
 */
function ToolStepsBlock({
  steps,
  streaming,
}: {
  steps: ToolStep[]
  streaming: boolean
}): React.JSX.Element | null {
  const [pinned, setPinned] = useState<boolean | null>(null)
  const open = pinned ?? streaming
  if (steps.length === 0) return null
  const running = steps.some((step) => step.status === 'running')

  return (
    <div className="steps">
      <button
        type="button"
        className="steps-header"
        onClick={() => setPinned(!open)}
        aria-expanded={open}
      >
        <span className="steps-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        工具过程 · {steps.length} 步
        {running ? <span className="steps-running">执行中</span> : null}
      </button>
      {open ? (
        <ol className="steps-list">
          {steps.map((step) => (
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
              {step.output ? <pre className="step-output">{step.output}</pre> : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}

/** Compact size label for the reasoning header: 8,432 → 8.4 千字. */
function formatCharCount(chars: number): string {
  const value = Math.max(0, Math.round(chars))
  if (value < 1000) return `${value} 字`
  if (value < 10_000) return `${(value / 1000).toFixed(1)} 千字`
  return `${(value / 10_000).toFixed(1)} 万字`
}

/**
 * Reasoning block above the answer.
 *
 * Live turns stream their text and start expanded; restored turns carry only a
 * character count and load the body on first expand, so reopening a session
 * never pays for reasoning nobody asked to read.
 */
function ThinkingBlock({
  message,
  streaming,
  busy,
  onLoad,
}: {
  message: ChatMessage
  streaming: boolean
  busy: boolean
  onLoad: (message: ChatMessage) => void
}): React.JSX.Element {
  // 'auto' follows the stream; a click pins the state so the user's choice
  // survives the turn finishing.
  const [pinned, setPinned] = useState<boolean | null>(null)
  const open = pinned ?? streaming
  const text = message.thinking
  const chars = message.thinkingChars ?? text?.length ?? 0

  function toggle(): void {
    if (open) {
      setPinned(false)
      return
    }
    setPinned(true)
    // History only knows the size until the body is fetched.
    if (text === undefined && chars > 0) onLoad(message)
  }

  return (
    <div className={`thinking${open ? ' open' : ''}`}>
      <button type="button" className="thinking-head" onClick={toggle} aria-expanded={open}>
        <span className="thinking-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="thinking-title">思考过程</span>
        {chars > 0 ? <span className="thinking-chars">{formatCharCount(chars)}</span> : null}
        {busy ? <span className="thinking-busy">读取中…</span> : null}
      </button>
      {open ? (
        <div className="thinking-body">
          {text ? (
            <>
              <div className="thinking-text">{text}</div>
              {message.thinkingTruncated ? (
                <p className="thinking-note">内容过长，只保存了前 {formatCharCount(chars)}。</p>
              ) : null}
            </>
          ) : busy ? (
            <p className="thinking-note">正在读取思考内容…</p>
          ) : message.thinkingRedacted ? (
            <p className="thinking-note">该模型返回的思考内容已被安全过滤，无法显示。</p>
          ) : (
            <p className="thinking-note">这条思考内容没有保存下来。</p>
          )}
        </div>
      ) : null}
    </div>
  )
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

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_STEPS: ToolStep[] = []

export function ChatView(): React.JSX.Element {
  // Per-session chat state: switching sessions renders the cached
  // conversation instantly, and background sessions keep accumulating
  // events tracked by run start/finish so nothing bleeds across panes.
  const chat = useAtomValue(activeChatAtom)
  const messages = chat?.messages ?? EMPTY_MESSAGES
  const status = chat?.status ?? 'idle'
  /** Manual or automatic summarization: the model is busy rewriting history,
   * so the composer is locked even when the run itself is idle. */
  const compacting = chat?.compacting ?? false
  const error = chat?.error ?? ''
  const toolSteps = chat?.toolSteps ?? EMPTY_STEPS
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const setActiveSessionId = useSetAtom(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const setSessions = useSetAtom(sessionsAtom)
  const activeSession = sessions.find((session) => session.id === activeSessionId)
  const mode = useAtomValue(modeAtom)
  const createSession = useSetAtom(createSessionAtom)
  // Blocks a second send while the start-run IPC is still in flight and the
  // session status has not flipped to 'streaming' yet.
  const sendingRef = useRef(false)
  // Composer draft follows the conversation: the text shares its bucket key
  // with the attachment chips below, so switching panes never carries a
  // half-written prompt — or an @reference that only exists in the previous
  // project — into the next conversation. A session that does not exist yet
  // drafts under `new:<mode>`, which keeps Agent and Chat apart.
  const [drafts, setDrafts] = useAtom(draftsAtom)
  // The active session lags one frame behind a mode flip (SessionList re-selects
  // the visible session in an effect), so only a session that actually belongs
  // to this mode may own the composer — otherwise the Agent/Chat switch would
  // briefly paint the other mode's draft into the box.
  const draftSessionId = activeSession?.mode === mode ? activeSession.id : null
  const draftKey = composerDraftKey(draftSessionId, mode)
  // The atom is the single source: it is hydrated from the main-process
  // bootstrap once at module load, so a restart shows the unsent text in the
  // very first frame and no render ever touches the disk.
  const input = drafts[draftKey] ?? ''
  /** Write one bucket explicitly: callers that clear after an await must not
   *  depend on whichever conversation is active by then. Every bucket persists,
   *  including `new:<mode>` — a prompt typed before any session exists has to
   *  come back after a restart too. */
  function writeDraft(key: string, value: string): void {
    setDrafts((previous) => ({ ...previous, [key]: value }))
    persistDraft(key, value)
  }
  function updateInput(value: string): void {
    writeDraft(draftKey, value)
  }

  // Selected attachments are composer drafts too, keyed by session so a
  // project/chat switch cannot leak files into another conversation.
  const [attachmentDrafts, setAttachmentDrafts] = useState<
    Record<string, AttachmentInfo[]>
  >({})
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const [attachmentError, setAttachmentError] = useState('')
  const [dragging, setDragging] = useState(false)
  // Images reviewed in the lightbox; the snapshot keeps the strip that was
  // visible when it opened, so later removals cannot shift the paging index.
  const [gallery, setGallery] = useState<{ items: AttachmentInfo[]; index: number } | null>(null)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const runStartedAt = useRef<number | null>(null)
  const attachmentDraftKey = activeSessionId ?? `new:${mode}`
  const pendingAttachments = attachmentDrafts[attachmentDraftKey] ?? []
  const pendingImages = useMemo(
    () => pendingAttachments.filter((attachment) => attachment.kind === 'image'),
    [pendingAttachments],
  )

  /* --- @-mention picker state (agent mode with a bound project) --- */
  const projects = useAtomValue(projectsAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const activeProject = projects.find((item) => item.id === activeProjectId) ?? null
  const mentionEnabled = mode === 'agent' && activeProject !== null
  const [fileTree, setFileTree] = useState<FileNode[]>([])
  // 会话生成目录（~/.nioma/sessions/<id>/generated）：与项目根不同源，但同样要能 @。
  const [generatedTree, setGeneratedTree] = useState<FileNode[]>([])
  // `at`/`end` bound the token being composed: resolving it as a selection
  // would paint a broken chip while the user is still typing the path.
  const [mention, setMention] = useState<{
    query: string
    index: number
    at: number
    end: number
  } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const compositionActiveRef = useRef(false)
  const compositionEndedAtRef = useRef<number | null>(null)
  const escapedTokenRef = useRef<string | null>(null)

  // 侧栏「引用到输入框」：追加 `@相对路径` 并聚焦。只有 Agent 模式（有绑定项目）才有意义，
  // Chat 模式不读文件，请求直接丢弃。
  const [referenceRequest, setReferenceRequest] = useAtom(composerReferenceAtom)
  useEffect(() => {
    if (!referenceRequest) return
    if (!mentionEnabled) {
      setReferenceRequest(null)
      return
    }

    const token = `@${referenceRequest.path} `
    const next = input === '' || input.endsWith(' ') ? `${input}${token}` : `${input} ${token}`
    updateInput(next)
    setReferenceRequest(null)

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      node.setSelectionRange(next.length, next.length)
    })
    // 只在请求变化时追加一次：input 变化不应重复触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceRequest, mentionEnabled])

  // A running turn gets a visible clock next to the stop button: a long silent
  // stream is the main reason people wonder whether anything is happening.
  useEffect(() => {
    if (status !== 'streaming' && status !== 'running') {
      runStartedAt.current = null
      setElapsedSeconds(0)
      return
    }
    if (runStartedAt.current === null) runStartedAt.current = Date.now()
    const tick = (): void => {
      const started = runStartedAt.current
      if (started !== null) setElapsedSeconds(Math.floor((Date.now() - started) / 1000))
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [status])

  // Grow with the draft up to a ceiling, so long prompts stay readable
  // without letting the composer swallow the conversation.
  useEffect(() => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`
  }, [input])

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

  // 生成目录没有 FILE_PUSH 通道，轮次结束后主动重拉；树很小，代价可忽略。
  useEffect(() => {
    if (!mentionEnabled || !activeSessionId) {
      setGeneratedTree([])
      return
    }

    let cancelled = false
    void window.nioma.attachments
      .generatedTree(activeSessionId)
      .then((nodes) => {
        if (!cancelled) setGeneratedTree(nodes)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [mentionEnabled, activeSessionId, status])

  const { list: flatEntries, byPath } = useMemo(
    () =>
      mergeMentionTrees([
        flattenTree(fileTree, 'project'),
        flattenTree(generatedTree, 'generated'),
      ]),
    [fileTree, generatedTree],
  )
  const mentionCandidates = useMemo(
    () => (mention ? filterMentionCandidates(flatEntries, mention.query) : []),
    [mention, flatEntries],
  )
  const { resolved: referenced } = useMemo(() => {
    if (!mention) return resolveMentions(input, byPath)
    const settled = `${input.slice(0, mention.at)}${input.slice(mention.end)}`
    return resolveMentions(settled, byPath)
  }, [input, mention, byPath])

  /**
   * 输入框内联高亮：已确定的 @引用画成药丸（嵌在文字流里），
   * 不再在输入框上方重复一排 chip。textarea 自己不能局部着色，所以用一层
   * 同步滚动、只画背景的镜像层垫在后面。
   */
  const mirrorSegments = useMemo(() => {
    const spans = mentionEnabled ? mentionSpans(input, byPath) : []
    if (spans.length === 0) return [{ text: input, kind: 'text' as const }]

    const parts: Array<{ text: string; kind: 'text' | 'ref' | 'broken' }> = []
    let cursor = 0

    for (const span of spans) {
      // 正在输入的这个 token 不画：每敲一个字符都变药丸会很吵，选完自然出现。
      if (mention && span.start === mention.at && span.end === mention.end) continue
      if (span.start < cursor) continue
      if (span.start > cursor) parts.push({ text: input.slice(cursor, span.start), kind: 'text' })
      const kind = span.known ? 'ref' : looksLikeStaleSelection(span.path) ? 'broken' : 'text'
      parts.push({ text: input.slice(span.start, span.end), kind })
      cursor = span.end
    }

    if (cursor < input.length) parts.push({ text: input.slice(cursor), kind: 'text' })
    return parts
  }, [input, byPath, mention, mentionEnabled])

  /** 镜像层不参与布局，靠 textarea 的滚动位置手动对齐。 */
  function syncMirrorScroll(node: HTMLTextAreaElement): void {
    const mirror = mirrorRef.current
    if (!mirror) return
    mirror.scrollTop = node.scrollTop
    mirror.scrollLeft = node.scrollLeft
  }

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
    const span = spanningMention(text, caret)
    if (!span) return
    setMention({ query, index: 0, at: span.at, end: caret })
  }

  /**
   * Insert one picked entry. `continue` seeds a fresh bare `@` after the
   * inserted path so several files can be attached without retyping; Enter and
   * clicks close the picker, Tab keeps it open for the next pick.
   */
  function selectMention(entry: FlatEntry, mode: MentionPickMode = 'close'): void {
    const element = textareaRef.current
    const caret = element?.selectionStart ?? input.length
    const span = spanningMention(input, caret)
    if (!span) return

    const at = span.at
    const head = `${input.slice(0, at)}@${entry.token} `
    const next = mode === 'continue' ? `${head}@${input.slice(caret)}` : `${head}${input.slice(caret)}`
    const nextCaret = head.length + (mode === 'continue' ? 1 : 0)
    updateInput(next)
    setMention(
      mode === 'continue'
        ? { query: '', index: 0, at: next.length - 1, end: next.length }
        : null,
    )
    escapedTokenRef.current = null

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (node) {
        node.focus()
        node.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  /** Replace the active token with `@<dir>/`, turning the picker into a folder view. */
  function drillIntoDir(entry: FlatEntry): void {
    const element = textareaRef.current
    const caret = element?.selectionStart ?? input.length
    const span = spanningMention(input, caret)
    if (!span) return

    const scoped = `${entry.token}/`
    const head = `${input.slice(0, span.at)}@${scoped}`
    updateInput(`${head}${input.slice(caret)}`)
    setMention({ query: scoped, index: 0, at: span.at, end: head.length })
    escapedTokenRef.current = null

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (node) {
        node.focus()
        node.setSelectionRange(head.length, head.length)
      }
    })
  }

  const setSearchOpen = useSetAtom(searchOpenAtom)
  const [focusTurn, setFocusTurn] = useAtom(focusTurnAtom)
  const [exporting, setExporting] = useState(false)
  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  const [channelSaving, setChannelSaving] = useState(false)
  // A session is created lazily on the first send, so the picker keeps the
  // draft choice per mode and hands it to session.create.
  const [draftChannels, setDraftChannels] = useAtom(draftChannelAtom)
  const selectedChannel = useMemo(() => {
    if (!channels?.length) return null
    if (activeSession?.channelId) {
      return channels.find((channel) => channel.id === activeSession.channelId) ?? null
    }
    const preferred = draftChannels[mode]?.channelId
    if (preferred) {
      const match = channels.find((channel) => channel.id === preferred)
      if (match) return match
    }
    return channels[0] ?? null
  }, [activeSession?.channelId, channels, draftChannels, mode])
  // The model belongs to the channel's list; a stale id falls back to its first
  // model so the composer never shows a model the channel cannot run.
  const selectedModelId = useMemo(() => {
    if (!selectedChannel) return ''
    const bound = activeSession?.channelId === selectedChannel.id ? activeSession.modelId : ''
    const draft = draftChannels[mode]
    const preferred =
      bound || (draft?.channelId === selectedChannel.id ? (draft.modelId ?? '') : '')
    return pickChannelModel(selectedChannel.models, preferred)
  }, [selectedChannel, activeSession?.channelId, activeSession?.modelId, draftChannels, mode])
  // MCP servers come from the shared snapshot the settings page also writes, so
  // a server added there shows up here without a reload. The composer only needs
  // names/enabled to render the picker, never a connection.
  const mcpServers = useAtomValue(mcpSnapshotAtom).servers
  const refreshMcp = useSetAtom(refreshMcpAtom)
  const [draftMcp, setDraftMcp] = useAtom(draftMcpAtom)
  const mcpChoice = useMemo<McpSessionChoice>(() => {
    if (mode === 'chat') return { mode: 'off' }
    if (activeSession?.mode === mode && activeSession.mcp) return activeSession.mcp
    return draftMcp[mode] ?? defaultMcpChoiceFor(mode)
  }, [activeSession?.mcp, activeSession?.mode, draftMcp, mode])
  const [mcpSaving, setMcpSaving] = useState(false)

  /**
   * MCP switches belong to a session, so the picker writes through immediately
   * and the runtime picks it up on the next turn; before the first send there is
   * no session yet, so the choice is remembered as a draft and handed to
   * `session.create`.
   */
  async function changeMcp(next: McpSessionChoice): Promise<void> {
    if (mode === 'chat' || mcpSaving) return
    if (!activeSession || activeSession.mode !== mode) {
      setDraftMcp((previous) => ({ ...previous, [mode]: next }))
      return
    }
    setMcpSaving(true)
    try {
      const updated = await window.nioma.session.setMcp(activeSession.id, next)
      setSessions((current) =>
        current.some((session) => session.id === updated.id)
          ? current.map((session) => (session.id === updated.id ? updated : session))
          : [updated, ...current],
      )
    } catch (cause) {
      updateSessionChat(activeSession.id, (state) => ({
        ...state,
        error: cause instanceof Error ? cause.message : '切换 MCP 设置失败',
      }))
    } finally {
      setMcpSaving(false)
    }
  }

  const [reverting, setReverting] = useState<string | null>(null)
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | null>(null)
  // 分叉中的消息 id：按钮要禁用，避免双击掉下两条一模一样的会话。
  const [forking, setForking] = useState<string | null>(null)
  const [rewinding, setRewinding] = useState<string | null>(null)
  // Reasoning body currently being fetched (message id), so the block can show
  // progress instead of an empty panel while the sidecar file is read.
  const [thinkingBusyId, setThinkingBusyId] = useState<string | null>(null)
  const copyTimer = useRef<number | null>(null)
  // The composer meter shows this conversation's context plus the cache/token
  // split of the last finished turn; the ring restores from the persisted
  // transcript, so it stays right across restarts and compactions.
  const latestUsage = [...messages].reverse().find((message) => message.usage)?.usage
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

  async function exportSession(format: 'markdown' | 'json'): Promise<void> {
    if (!activeSessionId || exporting) return
    setExporting(true)
    try {
      const result = await window.nioma.session.export(activeSessionId, format)
      if (result.saved && result.path) {
        notify.success({ title: '已导出对话', description: result.path })
      }
    } catch (cause) {
      notify.error({ title: '导出失败', description: formatIpcError(cause) })
    } finally {
      setExporting(false)
    }
  }

  // 检索结果跳转：滚到目标轮次并短暂高亮。只消费一次，读不到就放弃并清空，
  // 避免切回会话时又莫名跳一次。
  useEffect(() => {
    if (!focusTurn) return
    const target = focusTurn
    const timer = window.setTimeout(() => {
      const element = document.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(target)}"]`)
      if (element) {
        element.scrollIntoView({ block: 'center', behavior: 'smooth' })
        element.classList.add('turn-focus')
        window.setTimeout(() => element.classList.remove('turn-focus'), 1600)
      }
      setFocusTurn(null)
    }, 80)
    return () => window.clearTimeout(timer)
  }, [focusTurn, setFocusTurn, messages.length])

  // Load the MCP snapshot once; later changes arrive through the shared atom.
  useEffect(() => {
    void refreshMcp().catch(() => undefined)
  }, [refreshMcp])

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
      .catch((cause) => {
        // A log from a newer version (or an unreadable one) must not look like an
        // empty conversation: say why the pane has no history, then unlock it.
        updateSessionChat(activeSessionId, markLoaded)
        notify.error({
          title: '会话记录读取失败',
          description: formatIpcError(cause, '无法读取这段对话的历史'),
        })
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

  /**
   * 从这一轮分叉：源会话原样保留，新会话带走这一轮（含）之前的对话。
   *
   * 分叉出来的是一个独立会话，所以顺手把被分叉的那句用户输入预填进新会话的
   * 输入框：用户改一句话就能换方向继续，这正是 Pi `/fork` 的语义。文件改动
   * 不跟着走——两条分支共享同一个项目目录。
   */
  /**
   * 气泡底部的操作条。
   *
   * 复制两条消息都有；分叉与重做只挂在 assistant 气泡上——它们处置的是「这一轮
   * 的结果」，放在回复下方才不会读成「从这轮之前开始」。淡色常显、hover 加深，
   * 与侧栏的行内动作保持一致。
   */
  function renderMessageActions(message: ChatMessage): React.JSX.Element {
    const busy = status === 'streaming'
    const copyLabel =
      copied?.id === message.id
        ? copied.ok
          ? '已复制'
          : '复制失败'
        : '复制这条消息全文'

    return (
      <div className="message-actions">
        <Tooltip label={copyLabel}>
          <button
            type="button"
            className="ghost message-copy"
            disabled={message.status === 'streaming'}
            onClick={() => void copyMessage(message)}
            aria-label={copied?.id === message.id ? (copied.ok ? '已复制' : '复制失败') : '复制'}
          >
            {copied?.id === message.id ? (copied.ok ? <CheckIcon /> : <AlertIcon />) : <CopyIcon />}
          </button>
        </Tooltip>
        {message.role === 'assistant' && message.turnId ? (
          <>
            <Tooltip label="从这轮分叉 · 复制成一条新会话，换方向继续">
              <button
                type="button"
                className="ghost message-fork"
                disabled={busy || forking !== null}
                onClick={() => void forkFrom(message)}
                aria-label="从这轮分叉"
              >
                <ForkIcon />
              </button>
            </Tooltip>
            <Tooltip label="重做这一轮 · 这轮及之后的对话移出当前分支，提问放回输入框">
              <button
                type="button"
                className="ghost message-rewind"
                disabled={busy || rewinding !== null}
                onClick={() => void rewindFrom(message)}
                aria-label="重做这一轮"
              >
                <RewindIcon />
              </button>
            </Tooltip>
          </>
        ) : null}
      </div>
    )
  }

  /**
   * 这一轮的用户输入。
   *
   * 操作按钮挂在 assistant 气泡下方（处置的是这一轮的结果），所以回填输入框时
   * 不能直接用 `message.text`——那是回复正文。按 turnId 找回提问。
   */
  function promptOfTurn(turnId: string): string {
    return messages.find((item) => item.role === 'user' && item.turnId === turnId)?.text ?? ''
  }

  /** 这一轮及之后还剩几轮（用于回退确认文案）。 */
  function turnsFrom(turnId: string): number {
    const start = messages.findIndex((item) => item.role === 'user' && item.turnId === turnId)
    if (start < 0) return 1
    return messages.slice(start).filter((item) => item.role === 'user').length
  }

  async function forkFrom(message: ChatMessage): Promise<void> {
    if (!activeSessionId || forking || status === 'streaming') return
    const turnId = message.turnId
    if (!turnId) return

    setForking(message.id)
    try {
      const created = await window.nioma.session.fork({
        sessionId: activeSessionId,
        fromTurnId: turnId,
      })
      setSessions(await window.nioma.session.list())
      writeDraft(composerDraftKey(created.id, created.mode), promptOfTurn(turnId))
      setActiveSessionId(created.id)
      pushMessage({ tone: 'success', text: `已分叉为「${created.title}」` })
    } catch (cause) {
      pushMessage({ tone: 'error', text: formatIpcError(cause, '分叉失败') })
    } finally {
      setForking(null)
    }
  }

  /**
   * 回退到这一轮之前：同一会话内把分支点移回去，这轮及之后的轮次进入隐藏分支
   * （记录仍在磁盘上），输入框预填这轮的原文，改完重发就开出新分支。
   *
   * 回退的是对话，不是工作区：已经发生的文件改动不会自动撤销，确认框里写清楚。
   */
  async function rewindFrom(message: ChatMessage): Promise<void> {
    if (!activeSessionId || rewinding || status === 'streaming') return
    const turnId = message.turnId
    if (!turnId) return

    const dropped = turnsFrom(turnId)
    const ok = await confirm({
      title: '重做这一轮？',
      content:
        `这轮及之后的 ${dropped} 轮对话会从当前分支移出（记录仍保留在磁盘上），` +
        '这轮的提问会放回输入框，改完重发就从这里开出新分支。' +
        '已经发生的文件改动不会自动撤销，需要的话在改动列表里逐个撤销。',
      okText: '重做这一轮',
    })
    if (!ok) return

    setRewinding(message.id)
    try {
      const result = await window.nioma.session.rewind({ sessionId: activeSessionId, turnId })
      updateSessionChat(activeSessionId, (state) => replaceWithHistory(state, result.turns))
      writeDraft(draftKey, promptOfTurn(turnId))
      pushMessage({
        tone: 'success',
        text:
          result.dropped > 0
            ? `已回退 ${result.dropped} 轮，改完重发就会开出新分支`
            : '已经在分支点上了',
      })
    } catch (cause) {
      pushMessage({ tone: 'error', text: formatIpcError(cause, '回退失败') })
    } finally {
      setRewinding(null)
    }
  }

  /**
   * Fetch a restored turn's reasoning. History ships only the character count;
   * the body lives in a sidecar file and is read when the block is expanded.
   */
  async function loadThinking(message: ChatMessage): Promise<void> {
    const sessionId = activeSessionId
    const turnId = message.turnId
    if (!sessionId || !turnId || thinkingBusyId) return

    setThinkingBusyId(message.id)
    try {
      const result = await window.nioma.session.thinking(sessionId, turnId)
      updateSessionChat(sessionId, (state) => ({
        ...state,
        messages: state.messages.map((item) =>
          item.id === message.id ? { ...item, thinking: result?.text ?? '' } : item,
        ),
      }))
    } catch (cause) {
      pushMessage({
        tone: 'error',
        text: formatIpcError(cause, '读取思考内容失败'),
        ...(message.turnId ? { detail: `轮次 ${message.turnId}` } : {}),
      })
    } finally {
      setThinkingBusyId(null)
    }
  }

  async function changeChannel(channelId: string, modelId: string): Promise<void> {
    if (channelSaving) return
    if (!activeSessionId) {
      // No session yet: remember the choice and let the first send create the
      // session with it, instead of forcing a throwaway session to switch.
      setDraftChannels((previous) => ({ ...previous, [mode]: { channelId, modelId } }))
      return
    }
    if (channelId === selectedChannel?.id && modelId === selectedModelId) return
    setChannelSaving(true)
    try {
      const updated = await window.nioma.session.setChannel(activeSessionId, channelId, modelId)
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
    // Reuse the active conversation only when it belongs to the current mode: a
    // mode flip leaves the previous mode's session selected for a frame, and a
    // `new:<mode>` draft must never be sent into the wrong pane.
    if (activeSessionId && (!activeSession || activeSession.mode === mode)) return activeSessionId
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

  function removeDraftAttachment(attachmentId: string): void {
    setAttachmentDrafts((previous) => ({
      ...previous,
      [attachmentDraftKey]: (previous[attachmentDraftKey] ?? []).filter(
        (item) => item.id !== attachmentId,
      ),
    }))
  }


  async function pickAttachments(): Promise<void> {
    if (attachmentBusy || status === 'streaming' || compacting) return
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
    if (attachmentBusy || status === 'streaming' || compacting) return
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

  /**
   * Import files the user dropped or pasted. Only bytes travel over IPC; the
   * renderer never hands the main process a filesystem path, so a crafted
   * drop cannot become an arbitrary file read.
   */
  async function importFiles(files: File[], origin: 'drop' | 'paste'): Promise<void> {
    if (attachmentBusy || status === 'streaming' || compacting || files.length === 0) return
    setAttachmentBusy(true)
    setAttachmentError('')
    const created: AttachmentInfo[] = []
    const skipped: string[] = []
    let targetSessionId: string | null = null
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      targetSessionId = sessionId
      // Sequential writes keep attachments.json read-modify-write atomic at
      // the service level; parallel IPC calls could otherwise lose metadata.
      for (const file of files) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          skipped.push(file.name || '未命名文件')
          continue
        }
        const data = await readFileAsBase64(file)
        const isImage = (file.type || '').startsWith('image/')
        if (origin === 'paste' && isImage) {
          created.push(
            await window.nioma.attachments.createImage(
              sessionId,
              data,
              file.name || 'pasted-image',
              file.type || undefined,
            ),
          )
          continue
        }
        created.push(
          await window.nioma.attachments.createFile(
            sessionId,
            data,
            file.name || (isImage ? 'pasted-image' : 'dropped-file'),
            file.type || undefined,
          ),
        )
      }
      recordAttachments(sessionId, created)
      if (skipped.length > 0) {
        setAttachmentError(`已跳过超过 20MB 的文件：${skipped.join('、')}`)
      }
    } catch (cause) {
      // Preserve any files already imported before a later one failed.
      if (created.length > 0 && targetSessionId) recordAttachments(targetSessionId, created)
      setAttachmentError(cause instanceof Error ? cause.message : '添加附件失败')
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function send(): Promise<void> {
    // A seeded-but-unfinished `@` from Tab-continue must never reach the model.
    const text = stripDanglingMention(input).trim()
    if (!text || attachmentBusy || compacting) return
    const references = referenced.map((entry) => entry.token)
    // Clear the bucket the user actually submitted, captured before the await
    // below auto-creates a session and moves the active key.
    writeDraft(draftKey, '')
    setMention(null)
    escapedTokenRef.current = null
    await sendText(text, references, pendingAttachments)
  }

  async function sendText(
    text: string,
    referencedPaths: string[] = [],
    attachments: AttachmentInfo[] = [],
  ): Promise<void> {
    if (!text || status === 'streaming' || compacting || sendingRef.current || attachmentBusy) return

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
      resolved.map((entry) => entry.token),
      userMessage.attachments ?? [],
    )
  }

  async function stop(): Promise<void> {
    if (status !== 'streaming') return
    try {
      // 带上会话 id：多 run 之后“最后一个 run”不再等于“我看的这个会话”，
      // 停止必须精确到当前会话（并连带它的子会话）。
      await window.nioma.agent.stop(activeSessionId ?? undefined)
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
      // Reverting a generated file deletes it on disk. The side panel keeps its
      // own cached tree, so tell it the session files changed.
      notifyAttachmentsChanged(activeSessionId)
    } catch (cause) {
      updateSessionChat(activeSessionId, (state) => ({
        ...state,
        error: formatIpcError(cause, '撤销失败'),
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
                ? `${selectedChannel.label} · ${selectedModelId || '未选择模型'} · ${
                    mode === 'agent' ? '文件与命令工具已启用' : '纯对话，不执行文件与命令'
                  }`
                : activeSession?.channelId
                  ? '原模型渠道已不可用，请在输入框左侧重新选择'
                  : '尚未配置模型渠道'}
          </p>
        </div>
        <div className="chat-header-actions">
          <Tooltip label="搜索对话 (⌘F)">
            <button
              type="button"
              className="ghost"
              onClick={() => setSearchOpen(true)}
              aria-label="搜索对话"
            >
              搜索
            </button>
          </Tooltip>
          <Tooltip label="把当前对话导出为 Markdown（本地生成，不上传）">
            <button
              type="button"
              className="ghost"
              disabled={!activeSessionId}
              onClick={() => void exportSession('markdown')}
            >
              导出
            </button>
          </Tooltip>
        </div>
      </header>

      {channels !== null && !selectedChannel ? (
        <div className="alert error">
          {activeSession?.channelId
            ? '当前会话绑定的渠道已被删除，请在对话顶部重新选择。'
            : '请先在「设置 → 模型渠道」添加渠道并填入 API Key。'}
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
            <article
              key={message.id}
              className={`message ${message.role}`}
              {...(message.turnId ? { 'data-turn-id': message.turnId } : {})}
            >
              <div className="message-role">{message.role === 'user' ? '你' : 'Nioma'}</div>
              {message.role === 'assistant' &&
              (message.thinking !== undefined ||
                (message.thinkingChars ?? 0) > 0 ||
                message.thinkingRedacted) ? (
                <ThinkingBlock
                  message={message}
                  streaming={message.status === 'streaming'}
                  busy={thinkingBusyId === message.id}
                  onLoad={(item) => void loadThinking(item)}
                />
              ) : null}
              {message.role === 'assistant' ? (
                <ToolStepsBlock
                  steps={message.status === 'streaming' ? toolSteps : (message.steps ?? EMPTY_STEPS)}
                  streaming={message.status === 'streaming'}
                />
              ) : null}
              <div className={`message-text${message.role === 'assistant' ? ' markdown' : ''}`}>
                {message.role === 'assistant' ? (
                  message.text ? (
                    <Markdown text={message.text} />
                  ) : message.status === 'streaming' ? (
                    // With a reasoning block already visible, "思考中…" would say
                    // the same thing twice.
                    message.thinking ? '' : '思考中…'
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
              <TurnDeliverables deliverables={message.deliverables} changes={message.changes ?? []} />
              <TurnInteractions interactions={message.interactions} />
              <div className="message-foot">
                {message.role === 'assistant' && message.status && message.status !== 'streaming' ? (
                  <div className={`message-status ${message.status}`}>
                    {statusLabel(message.status)}
                    {message.status === 'failed' ||
                    message.status === 'stopped' ||
                    message.status === 'interrupted' ? (
                      <Tooltip label="重新发送这一轮的输入">
                        <button
                          type="button"
                          className="ghost message-retry"
                          disabled={status === 'streaming'}
                          onClick={() => void retry(message.id)}
                        >
                          重试
                        </button>
                      </Tooltip>
                    ) : null}
                  </div>
                ) : null}
                {message.role === 'assistant' && message.status === 'streaming' && message.startedAt ? (
                  <TurnClock startedAt={message.startedAt} tick={elapsedSeconds} />
                ) : null}
                {message.role === 'assistant' &&
                message.status !== 'streaming' &&
                typeof message.durationMs === 'number' ? (
                  <span className="message-meta">
                    耗时 {formatDurationMs(message.durationMs)}
                    {message.startedAt !== undefined ? (
                      <span className="message-meta-clock">{formatClockTime(message.startedAt)}</span>
                    ) : null}
                  </span>
                ) : null}
                {renderMessageActions(message)}
              </div>
            </article>
          ))
        )}
        </div>

        {showJump ? (
          <button type="button" className="jump-latest" onClick={scrollToLatest}>
            ↓ 回到最新
          </button>
        ) : null}
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <SessionTaskPanel
        sessionId={draftSessionId}
        busy={status === 'running' || status === 'streaming'}
      />

      <div className="composer">
        <div
          className={`composer-card${dragging ? ' drop-active' : ''}`}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            if (!dragging) setDragging(true)
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget
            if (next instanceof Node && event.currentTarget.contains(next)) return
            setDragging(false)
          }}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            const files = Array.from(event.dataTransfer.files)
            if (files.length > 0) void importFiles(files, 'drop')
          }}
        >
          {pendingAttachments.length > 0 || attachmentBusy ? (
            <div className="composer-chips" aria-label="本轮已选内容">
              {pendingAttachments.map((attachment) => (
                <AttachmentChip
                  key={attachment.id}
                  sessionId={activeSessionId ?? ''}
                  attachment={attachment}
                  onRemove={() => removeDraftAttachment(attachment.id)}
                  onOpen={
                    attachment.kind === 'image'
                      ? () =>
                          setGallery({
                            items: pendingImages,
                            index: Math.max(
                              0,
                              pendingImages.findIndex((item) => item.id === attachment.id),
                            ),
                          })
                      : undefined
                  }
                />
              ))}
              {attachmentBusy ? <span className="attachment-busy">正在保存附件…</span> : null}
            </div>
          ) : null}

          {mention ? (
            <MentionPicker
              query={mention.query}
              candidates={mentionCandidates}
              activeIndex={mention.index}
              canDrill={mentionCandidates[mention.index]?.type === 'dir'}
              onPick={selectMention}
              onHover={(index) =>
                setMention((current) => (current ? { ...current, index } : current))
              }
              onEscape={() => {
                escapedTokenRef.current = mention.query
                setMention(null)
                updateInput(stripDanglingMention(input))
              }}
            />
          ) : null}

          <div className="composer-input">
            {mentionEnabled ? (
              <div className="composer-mirror" ref={mirrorRef} aria-hidden="true">
                {mirrorSegments.map((part, index) =>
                  part.kind === 'text' ? (
                    <span key={index}>{part.text}</span>
                  ) : (
                    <span
                      key={index}
                      className={part.kind === 'ref' ? 'mention-pill' : 'mention-pill is-broken'}
                    >
                      {part.text}
                    </span>
                  ),
                )}
                {'\n'}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              data-composer-input="true"
              value={input}
              disabled={compacting}
              onChange={(event) => updateFromText(event.target.value, event.target.selectionStart ?? 0)}
              onScroll={(event) => syncMirrorScroll(event.currentTarget)}
              onCompositionStart={() => {
                compositionActiveRef.current = true
                compositionEndedAtRef.current = null
              }}
              onCompositionEnd={() => {
                compositionActiveRef.current = false
                compositionEndedAtRef.current = performance.now()
              }}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  isImeConfirmationKey({
                    isComposing: event.nativeEvent.isComposing,
                    keyCode: event.nativeEvent.keyCode,
                    compositionActive: compositionActiveRef.current,
                    compositionEndedAt: compositionEndedAtRef.current,
                    now: performance.now(),
                  })
                )
                  return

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
                  if (event.key === 'ArrowRight') {
                    const entry = mentionCandidates[mention.index]
                    if (entry && entry.type === 'dir') {
                      event.preventDefault()
                      drillIntoDir(entry)
                    }
                    return
                  }
                  if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = mentionCandidates[mention.index]
                    if (!picked) return
                    event.preventDefault()
                    selectMention(picked, event.key === 'Tab' ? 'continue' : 'close')
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    escapedTokenRef.current = mention.query
                    setMention(null)
                    updateInput(stripDanglingMention(input))
                    return
                  }
                }

                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  send()
                }
              }}
              onBlur={() => setMention(null)}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files)
                if (files.length > 0) {
                  event.preventDefault()
                  void importFiles(files, 'paste')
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
                compacting
                  ? '正在压缩上下文，完成后可继续输入'
                  : mentionEnabled
                    ? '输入任务，@ 引用项目文件'
                    : '输入任务'
              }
              rows={1}
            />
          </div>

          <div className="composer-toolbar">
            <Tooltip label="添加附件 · 也可拖拽文件到输入框或直接粘贴">
              <button
                type="button"
                className="tool-icon"
                disabled={status === 'streaming' || attachmentBusy || compacting}
                onClick={() => void pickAttachments()}
                aria-label="添加附件"
              >
                <AttachIcon />
              </button>
            </Tooltip>
            {compacting ? (
              <span className="composer-status" aria-live="polite">
                <span className="composer-status-dot" aria-hidden="true" />
                压缩中
              </span>
            ) : status === 'streaming' || status === 'running' ? (
              <span className="composer-status" aria-live="polite">
                <span className="composer-status-dot" aria-hidden="true" />
                执行中
                {toolSteps.length > 0 ? ` · 工具 ${toolSteps.length} 步` : ''}
              </span>
            ) : (
              <span className="composer-hint">Enter 发送 · Shift+Enter 换行</span>
            )}
            {/* Right-hand cluster: usage ring, model, then the send/stop action,
                so the ring never pushes the primary button away from the edge. */}
            <div className="composer-meta">
              <ContextMeter
                sessionId={activeSessionId}
                context={chat?.context}
                usage={latestUsage}
                compacting={chat?.compacting ?? false}
                notice={chat?.contextNotice ?? ''}
                error={chat?.contextError ?? ''}
                disabled={status === 'streaming' || status === 'running'}
                canCompact={Boolean(activeSessionId) && messages.length > 0}
              />
              <McpSelector
                servers={mcpServers}
                choice={mcpChoice}
                disabled={mode === 'chat'}
                busy={mcpSaving}
                onSelect={(next) => void changeMcp(next)}
              />
              <ModelSelector
                channels={channels}
                selectedChannelId={selectedChannel?.id ?? null}
                selectedModelId={selectedModelId || null}
                disabled={channelSaving}
                onSelect={(channelId, modelId) => void changeChannel(channelId, modelId)}
              />
              {status === 'streaming' || status === 'running' ? (
                <Tooltip label="停止当前运行 · Esc">
                  <button
                    type="button"
                    className="composer-stop"
                    onClick={() => void stop()}
                    aria-label="停止"
                  >
                    <StopIcon />
                    <span className="composer-stop-time">{formatRunDuration(elapsedSeconds)}</span>
                  </button>
                </Tooltip>
              ) : (
                <Tooltip label={selectedChannel ? '发送 · Enter' : '先配置模型渠道'}>
                  <button
                    type="button"
                    className="composer-send"
                    onClick={() => void send()}
                    disabled={!input.trim() || !selectedChannel || attachmentBusy || compacting}
                    aria-label="发送"
                  >
                    <SendIcon />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          {dragging ? <p className="composer-drop-hint">松开即可把文件加入本轮附件</p> : null}
        </div>

        {attachmentError ? (
          <div className="alert error attachment-error">{attachmentError}</div>
        ) : null}
      </div>

      {gallery && activeSessionId ? (
        <AttachmentLightbox
          sessionId={activeSessionId}
          items={gallery.items}
          index={gallery.index}
          onIndexChange={(index) =>
            setGallery((current) => (current ? { ...current, index } : current))
          }
          onClose={() => setGallery(null)}
        />
      ) : null}
    </section>
  )
}
