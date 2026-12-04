import { useEffect, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { RuntimeEvent, ToolStep } from '@nioma/protocol'
import {
  chatErrorAtom,
  chatMessagesAtom,
  chatStatusAtom,
  lastChangesAtom,
  lastTurnIdAtom,
  nextMessageId,
  toolStepsAtom,
  type ChatMessage,
  type ChatStatus,
} from '../atoms/chat-atoms'
import { activeSessionIdAtom, createSessionAtom, modeAtom } from '../atoms/session-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'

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

export function ChatView(): React.JSX.Element {
  const [messages, setMessages] = useAtom(chatMessagesAtom)
  const [status, setStatus] = useAtom(chatStatusAtom)
  const [error, setError] = useAtom(chatErrorAtom)
  const [lastChanges, setLastChanges] = useAtom(lastChangesAtom)
  const [lastTurnId, setLastTurnId] = useAtom(lastTurnIdAtom)
  const [toolSteps, setToolSteps] = useAtom(toolStepsAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const mode = useAtomValue(modeAtom)
  const createSession = useSetAtom(createSessionAtom)
  // Auto-created sessions have no history: skip the reset+reload cycle that
  // would otherwise wipe the optimistically appended first messages.
  const freshSessionRef = useRef<string | null>(null)
  const [input, setInput] = useState('')
  const [channelLabel, setChannelLabel] = useState<string | null>(null)
  const [reverting, setReverting] = useState<string | null>(null)
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | null>(null)
  const copyTimer = useRef<number | null>(null)
  const [stepsOpen, setStepsOpen] = useState(true)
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

  useEffect(() => {
    // A session auto-created by the first send has no history to restore.
    if (freshSessionRef.current && freshSessionRef.current === activeSessionId) {
      freshSessionRef.current = null
      return
    }
    // Reset the pane whenever the active session changes, then restore history.
    setMessages([])
    setToolSteps([])
    setLastChanges([])
    setLastTurnId(null)
    setError('')
    setStatus('idle')
    if (!activeSessionId) return

    let cancelled = false
    void window.nioma.session
      .history(activeSessionId)
      .then((turns) => {
        if (cancelled || turns.length === 0) return

        const restored = turns.flatMap((turn) => [
          { id: `${turn.id}-user`, role: 'user' as const, text: turn.input },
          {
            id: `${turn.id}-assistant`,
            role: 'assistant' as const,
            text: turn.text,
            status: turn.status,
          },
        ])

        setMessages(restored)
        setLastChanges(turns[turns.length - 1]?.changes ?? [])
        setLastTurnId(turns[turns.length - 1]?.id ?? null)
        setToolSteps(turns[turns.length - 1]?.steps ?? [])
      })
      .catch(() => {})

    return () => {
      cancelled = true
    }
  }, [
    activeSessionId,
    setMessages,
    setToolSteps,
    setLastChanges,
    setLastTurnId,
    setError,
    setStatus,
  ])

  useEffect(() => {
    return subscribeAgentEvents((event: RuntimeEvent) => {
      if (event.type === 'run.started') {
        setToolSteps([])
        setStepsOpen(true)
      }

      if (event.type === 'run.tool') {
        setToolSteps((previous) => {
          const index = previous.findIndex((step) => step.id === event.step.id)
          if (index === -1) return [...previous, event.step]
          const next = [...previous]
          next[index] = event.step
          return next
        })
      }

      if (event.type === 'run.delta') {
        setMessages((previous) => {
          const next = [...previous]
          const last = next[next.length - 1]
          if (last?.role === 'assistant') {
            next[next.length - 1] = {
              ...last,
              text: last.text + event.delta.text,
              status: 'streaming',
            }
          } else {
            next.push({
              id: nextMessageId(),
              role: 'assistant',
              text: event.delta.text,
              status: 'streaming',
            })
          }
          return next
        })
      }

      if (event.type === 'run.finished') {
        setStatus(event.status)
        setLastChanges(event.changes ?? [])
        setLastTurnId(event.runId)
        if (event.steps) setToolSteps(event.steps)
        setMessages((previous) => {
          if (event.text) {
            const next = previous.filter(
              (message) => !(message.role === 'assistant' && message.status === 'streaming'),
            )
            next.push({
              id: nextMessageId(),
              role: 'assistant',
              text: event.text,
              status: event.status,
            })
            return next
          }

          const next = [...previous]
          const last = next[next.length - 1]
          if (last?.role === 'assistant') {
            next[next.length - 1] = { ...last, status: event.status }
          }
          return next
        })
      }
    })
  }, [setMessages, setStatus, setLastChanges, setLastTurnId, setToolSteps])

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
    setInput('')
    await sendText(text)
  }

  async function sendText(text: string): Promise<void> {
    if (!text || status === 'streaming') return

    // First send in a mode with no sessions yet: create one on the fly
    // instead of silently swallowing the message.
    let sessionId = activeSessionId
    if (!sessionId) {
      const created = await createSession()
      if (!created) return
      freshSessionRef.current = created.id
      sessionId = created.id
    }

    setError('')
    setStatus('streaming')
    setMessages((previous) => [
      ...previous,
      { id: nextMessageId(), role: 'user', text },
      { id: nextMessageId(), role: 'assistant', text: '', status: 'streaming' },
    ])

    try {
      await window.nioma.agent.send(text, sessionId)
    } catch (cause) {
      setStatus('failed')
      setError(cause instanceof Error ? cause.message : '发送失败')
      setMessages((previous) => {
        const next = [...previous]
        const last = next[next.length - 1]
        if (last?.role === 'assistant' && !last.text) next.pop()
        return next
      })
    }
  }

  /** Resend the user input that produced a failed/stopped assistant turn. */
  async function retry(assistantMessageId: string): Promise<void> {
    if (status === 'streaming') return
    const index = messages.findIndex((message) => message.id === assistantMessageId)
    if (index < 1) return
    const userMessage = messages[index - 1]
    if (userMessage?.role !== 'user' || !userMessage.text) return
    await sendText(userMessage.text)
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
    setError('')
    try {
      const result = await window.nioma.session.revert(activeSessionId, lastTurnId, path)
      setLastChanges(result.changes)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '撤销失败')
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
          <div className="empty">
            <p>发一条消息开始。</p>
            <p className="muted">
              {mode === 'agent'
                ? '先在左侧导入项目目录，Agent 就能读写文件、执行命令。'
                : 'Chat 模式不读写文件，适合问答与讨论。'}
            </p>
          </div>
        ) : (
          messages.map((message) => (
            <article key={message.id} className={`message ${message.role}`}>
              <div className="message-role">{message.role === 'user' ? '你' : 'Nioma'}</div>
              <div className="message-text">
                {message.text || (message.status === 'streaming' ? '思考中…' : '')}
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
              onClick={() => setStepsOpen((open) => !open)}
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
        <textarea
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
          placeholder="输入任务，Enter 发送，Shift+Enter 换行"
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
