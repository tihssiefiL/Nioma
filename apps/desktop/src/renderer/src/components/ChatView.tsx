import { useEffect, useRef, useState } from 'react'
import { useAtom } from 'jotai'
import type { RuntimeEvent } from '@nioma/protocol'
import {
  chatErrorAtom,
  chatMessagesAtom,
  chatStatusAtom,
  historyLoadedAtom,
  lastChangesAtom,
  lastTurnIdAtom,
  nextMessageId,
  type ChatStatus,
} from '../atoms/chat-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'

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

export function ChatView(): React.JSX.Element {
  const [messages, setMessages] = useAtom(chatMessagesAtom)
  const [status, setStatus] = useAtom(chatStatusAtom)
  const [error, setError] = useAtom(chatErrorAtom)
  const [lastChanges, setLastChanges] = useAtom(lastChangesAtom)
  const [lastTurnId, setLastTurnId] = useAtom(lastTurnIdAtom)
  const [historyLoaded, setHistoryLoaded] = useAtom(historyLoadedAtom)
  const [input, setInput] = useState('')
  const [channelLabel, setChannelLabel] = useState<string | null>(null)
  const [reverting, setReverting] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void window.nioma.channels
      .list()
      .then((list) => setChannelLabel(list[0]?.label ?? null))
      .catch(() => setChannelLabel(null))
  }, [])

  useEffect(() => {
    if (historyLoaded) return
    setHistoryLoaded(true)

    void window.nioma.session
      .history()
      .then((turns) => {
        if (turns.length === 0) return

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
        setStatus('idle')
      })
      .catch(() => {})
  }, [historyLoaded, setHistoryLoaded, setLastChanges, setLastTurnId, setMessages, setStatus])

  useEffect(() => {
    return subscribeAgentEvents((event: RuntimeEvent) => {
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
  }, [setMessages, setStatus, setLastChanges, setLastTurnId])

  useEffect(() => {
    const element = scrollRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [messages])

  async function send(): Promise<void> {
    const text = input.trim()
    if (!text || status === 'streaming') return

    setError('')
    setInput('')
    setStatus('streaming')
    setMessages((previous) => [
      ...previous,
      { id: nextMessageId(), role: 'user', text },
      { id: nextMessageId(), role: 'assistant', text: '', status: 'streaming' },
    ])

    try {
      await window.nioma.agent.send(text)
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

  async function stop(): Promise<void> {
    if (status !== 'streaming') return
    try {
      await window.nioma.agent.stop()
    } catch {
      // Runtime may already be idle.
    }
  }

  async function revert(path: string): Promise<void> {
    if (!lastTurnId || reverting) return
    setReverting(path)
    setError('')
    try {
      const result = await window.nioma.session.revert(lastTurnId, path)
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
            {channelLabel ? `${channelLabel} · 工具已禁用，仅验证流式对话` : '尚未配置模型渠道'}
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
            <p className="muted">当前版本只做纯对话验证，文件工具会在 M2 接入。</p>
          </div>
        ) : (
          messages.map((message) => (
            <article key={message.id} className={`message ${message.role}`}>
              <div className="message-role">{message.role === 'user' ? '你' : 'Nioma'}</div>
              <div className="message-text">
                {message.text || (message.status === 'streaming' ? '思考中…' : '')}
              </div>
              {message.role === 'assistant' && message.status && message.status !== 'streaming' ? (
                <div className={`message-status ${message.status}`}>
                  {statusLabel(message.status)}
                </div>
              ) : null}
            </article>
          ))
        )}
      </div>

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
            <button type="button" onClick={() => void stop()}>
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
