import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { ChangedFile, FileNode, ToolStep } from '@nioma/protocol'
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
} from '../lib/chat-reducer'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, createSessionAtom, modeAtom } from '../atoms/session-atoms'
import { draftsAtom } from '../atoms/ui-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'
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

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_STEPS: ToolStep[] = []
const EMPTY_CHANGES: ChangedFile[] = []

export function ChatView(): React.JSX.Element {
  // Per-session chat state: switching sessions renders the cached
  // conversation instantly, and background sessions keep accumulating
  // events tracked by run start/finish so nothing bleeds across panes.
  const chat = useAtomValue(activeChatAtom)
  const messages = chat?.messages ?? EMPTY_MESSAGES
  const status = chat?.status ?? 'idle'
  const error = chat?.error ?? ''
  const toolSteps = chat?.toolSteps ?? EMPTY_STEPS
  const lastChanges = chat?.changes ?? EMPTY_CHANGES
  const lastTurnId = chat?.turnId ?? null
  const activeSessionId = useAtomValue(activeSessionIdAtom)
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

  const [channelLabel, setChannelLabel] = useState<string | null>(null)
  const [reverting, setReverting] = useState<string | null>(null)
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | null>(null)
  const copyTimer = useRef<number | null>(null)
  const stepsOpen = chat?.stepsOpen ?? true
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  useEffect(() => {
    void window.nioma.channels
      .list()
      .then((list) => setChannelLabel(list[0]?.label ?? null))
      .catch(() => setChannelLabel(null))
  }, [])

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

  useEffect(() => {
    const element = scrollRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [messages])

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

  async function send(): Promise<void> {
    const text = input.trim()
    if (!text) return
    const references = referenced.map((entry) => entry.path)
    updateInput('')
    setMention(null)
    escapedTokenRef.current = null
    await sendText(text, references)
  }

  async function sendText(text: string, referencedPaths: string[] = []): Promise<void> {
    if (!text || status === 'streaming' || sendingRef.current) return

    // First send in a mode with no sessions yet: create one on the fly
    // instead of silently swallowing the message.
    let sessionId = activeSessionId
    if (!sessionId) {
      const created = await createSession()
      if (!created) return
      sessionId = created.id
    }

    sendingRef.current = true
    try {
      // The runId arrives before any event can reference it, so the user
      // echo and streaming placeholder can share the turn identity from the
      // start and later events (delta/finished) latch onto it precisely.
      const { runId } = await window.nioma.agent.send(text, sessionId, referencedPaths)
      updateSessionChat(sessionId, (state) => appendUserTurn(state, text, runId))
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
    await sendText(userMessage.text, resolved.map((entry) => entry.path))
  }

  async function stop(): Promise<void> {
    if (status !== 'streaming') return
    try {
      await window.nioma.agent.stop()
    } catch {
      // Runtime may already be idle.
    }
  }

  async function revert(path: string): Promise<void> {
    if (!lastTurnId || reverting || !activeSessionId) return
    setReverting(path)
    try {
      const result = await window.nioma.session.revert(activeSessionId, lastTurnId, path)
      updateSessionChat(activeSessionId, (state) => ({ ...state, changes: result.changes }))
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
        <div>
          <h1>对话</h1>
          <p className="muted">
            {channelLabel
              ? mode === 'agent'
                ? `${channelLabel} · 文件与命令工具已启用`
                : `${channelLabel} · 纯对话，不执行文件与命令`
              : '尚未配置模型渠道'}
          </p>
        </div>
      </header>

      {channelLabel === null ? (
        <div className="alert error">请先在「设置 → 模型配置」添加渠道并填入 API Key。</div>
      ) : null}

      <div className="messages" ref={scrollRef}>
        {messages.length === 0 ? (
          activeSessionId && (!chat || !chat.loaded) ? (
            // First open after launch while the log is still being read;
            // never show the "send a message" empty state here — that is
            // exactly what flashed over real conversations on switching.
            <div className="empty">
              <p>正在加载会话…</p>
            </div>
          ) : (
            <div className="empty">
              <p>发一条消息开始。</p>
              <p className="muted">
                {mode === 'agent'
                  ? '先在左侧导入项目目录，Agent 就能读写文件、执行命令。'
                  : 'Chat 模式不读写文件，适合问答与讨论。'}
              </p>
            </div>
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

        {lastChanges.length > 0 ? (
          <div className="changes">
            <div className="changes-header">本轮改动 · {lastChanges.length} 个文件</div>
            <ul className="changes-list">
              {lastChanges.map((file) => (
                <li key={file.path} className="change-item">
                  <span className="change-path" title={file.path}>
                    {file.path.split('/').slice(-2).join('/')}
                  </span>
                  <span className="change-add">+{file.added}</span>
                  <span className="change-del">-{file.removed}</span>
                  {file.reverted ? (
                    <span className="change-reverted">已撤销</span>
                  ) : (
                    <button
                      type="button"
                      className="change-revert"
                      disabled={reverting !== null || status === 'streaming'}
                      onClick={() => void revert(file.path)}
                    >
                      {reverting === file.path ? '撤销中…' : '撤销'}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <div className="composer">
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
          onClick={(event) => updateFromText(input, event.currentTarget.selectionStart ?? 0)}
          placeholder={
            mentionEnabled
              ? '输入任务，Enter 发送，Shift+Enter 换行，@ 引用项目文件'
              : '输入任务，Enter 发送，Shift+Enter 换行'
          }
          rows={3}
        />
        <div className="composer-actions">
          {status === 'streaming' ? (
            <button type="button" onClick={() => void stop()} title="停止 (Esc)">
              停止
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              onClick={() => void send()}
              disabled={!input.trim() || channelLabel === null}
            >
              发送
            </button>
          )}
        </div>
      </div>
    </section>
  )
}
