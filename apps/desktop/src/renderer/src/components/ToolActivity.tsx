import { useState } from 'react'
import { mediaUrlForGenerated, type ToolStep } from '@nioma/protocol'
import type { ChatMessage } from '../atoms/chat-atoms'
import { formatRunDuration } from '../lib/relative-time'

/** 工具过程与思考块：只吃 props（步骤列表、消息、加载回调），不碰会话状态。 */

/**
 * Live clock on a streaming reply. `tick` is the pane's once-per-second
 * counter: it exists to force a re-render (a running turn must look alive),
 * while the elapsed value comes from the runtime's own start stamp so the
 * number stays right when this pane was opened mid-run.
 */
export function TurnClock({ startedAt, tick }: { startedAt: number; tick: number }): React.JSX.Element {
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
export function ToolStepsBlock({
  steps,
  streaming,
  sessionId,
  onOpenFile,
}: {
  steps: ToolStep[]
  streaming: boolean
  /** 生成文件预览需要它拼 nioma-media:// 地址；缺省时不渲染缩略图。 */
  sessionId?: string
  onOpenFile?: (file: string) => void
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
              {/*
                截图缩略图：走 nioma-media:// 从会话生成目录加载，
                不把 base64 写进对话正文（那会永久占上下文并每轮重发）。
              */}
              {step.file && sessionId ? (
                <button
                  type="button"
                  className="step-thumb"
                  onClick={() => onOpenFile?.(step.file as string)}
                  title="在预览面板中打开"
                >
                  <img
                    src={mediaUrlForGenerated(sessionId, step.file)}
                    alt={`${step.name} 产出 ${step.file}`}
                    loading="lazy"
                  />
                </button>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}

/** Compact size label for the reasoning header: 8,432 → 8.4 千字. */
export function formatCharCount(chars: number): string {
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
export function ThinkingBlock({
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

export function toolStatusLabel(status: ToolStep['status']): string {
  switch (status) {
    case 'ok':
      return '完成'
    case 'error':
      return '出错'
    default:
      return '执行中'
  }
}

export function toolInputSummary(step: ToolStep): string {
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

