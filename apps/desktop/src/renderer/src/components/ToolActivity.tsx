import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import { mediaUrlForGenerated, type ToolStep } from '@nioma/protocol'
import { ToolIcon } from '../ui/icons'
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
  // 与已结束轮次的「耗时」同一行位置，但两者不能长一样：
  // 这里正在跑，需要被一眼看到；「耗时」是事后账，应该安静地退到背景里。
  return (
    <span className="message-meta is-running">
      <span className="message-meta-dot" aria-hidden="true" />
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
            <ToolStepItem
              key={step.id}
              step={step}
              sessionId={sessionId}
              onOpenFile={onOpenFile}
            />
          ))}
        </ol>
      ) : null}
    </div>
  )
}

/** 单个工具步骤：大型输出只挂载有限字符，完整内容仍保留在状态里并可按需分页/复制。 */
const STEP_OUTPUT_FIRST_CHARS = 64 * 1024
const STEP_OUTPUT_PAGE_CHARS = 128 * 1024

function ToolStepItem({
  step,
  sessionId,
  onOpenFile,
}: {
  step: ToolStep
  sessionId?: string
  onOpenFile?: (file: string) => void
}): React.JSX.Element {
  const [visibleChars, setVisibleChars] = useState(STEP_OUTPUT_FIRST_CHARS)
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle')
  const output = step.output ?? ''
  const truncated = output.length > visibleChars

  async function copyFullOutput(): Promise<void> {
    try {
      await window.nioma.clipboard.write(output)
      setCopyState('ok')
    } catch {
      setCopyState('fail')
    }
  }

  return (
    <li className={`step-item ${step.status}`}>
      <div className="step-line">
        <span className="step-name">
          <ToolIcon name={step.name} />
          {step.name}
        </span>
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
      {output ? (
        truncated ? (
          <>
            <pre className="step-output">{output.slice(0, visibleChars)}</pre>
            <div className="step-output-more" role="status">
              <span>
                内容较长，已显示前 {visibleChars.toLocaleString()} / {output.length.toLocaleString()} 字符
              </span>
              <button
                type="button"
                className="ghost step-output-load"
                onClick={() => setVisibleChars((current) => current + STEP_OUTPUT_PAGE_CHARS)}
              >
                再显示 {STEP_OUTPUT_PAGE_CHARS / 1024}K 字符
              </button>
              <button
                type="button"
                className="ghost step-output-copy"
                onClick={() => void copyFullOutput()}
              >
                {copyState === 'ok' ? '已复制完整内容' : copyState === 'fail' ? '复制失败' : '复制完整内容'}
              </button>
            </div>
          </>
        ) : (
          <pre className="step-output">{output}</pre>
        )
      ) : null}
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
  segment,
  segmentIndex,
}: {
  message: ChatMessage
  streaming: boolean
  busy: boolean
  onLoad: (message: ChatMessage) => void
  /** 分段显示时本段文本；缺省用整轮的 message.thinking。 */
  segment?: string
  /** 分段序号（从 1 起）；只有交错布局的多段思考才传。 */
  segmentIndex?: number
}): React.JSX.Element {
  // 'auto' follows the stream; a click pins the state so the user's choice
  // survives the turn finishing.
  const [pinned, setPinned] = useState<boolean | null>(null)
  const open = pinned ?? streaming
  const text = segment !== undefined ? segment : message.thinking
  const textRef = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    const node = textRef.current
    if (!node) follow.current = true
    else if (streaming && follow.current) node.scrollTop = node.scrollHeight
  }, [open, streaming, text])

  // 分段时头部字数是本段的长度；整轮字数只有在单块视图下才对得上。
  const chars = segment !== undefined ? segment.length : (message.thinkingChars ?? text?.length ?? 0)
  const truncated = segment !== undefined ? undefined : message.thinkingTruncated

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
        <span className="thinking-title">
          {segmentIndex !== undefined ? `思考过程 ${segmentIndex}` : '思考过程'}
        </span>
        {chars > 0 ? <span className="thinking-chars">{formatCharCount(chars)}</span> : null}
        {busy ? <span className="thinking-busy">读取中…</span> : null}
      </button>
      {open ? (
        <div className="thinking-body">
          {text ? (
            <>
              <div
                className="thinking-text"
                ref={textRef}
                onScroll={({ currentTarget: node }) => {
                  follow.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 8
                }}
              >
                {text}
              </div>
              {truncated ? (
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


/**
 * 思考与工具步骤的交错布局。
 *
 * 运行时把「思考→工具调用→再思考」的多段思考拼成一条整轮文本；分段点由
 * chat-reducer 在工具事件到达时记录（thinkingBreaks）。没有分段点（历史轮次、
 * 刷新恢复、canonical 不一致）时退回原布局：思考块在上，工具块在下。
 *
 * 每一段思考后跟它触发的那些工具步骤；末段思考后跟剩余步骤，与正文衔接。
 */
export function ThinkingStepsFlow({
  message,
  toolSteps,
  streaming,
  busy,
  onLoad,
  sessionId,
  onOpenFile,
}: {
  message: ChatMessage
  toolSteps: ToolStep[]
  streaming: boolean
  busy: boolean
  onLoad: (message: ChatMessage) => void
  sessionId?: string
  onOpenFile?: (file: string) => void
}): React.JSX.Element {
  const breaks = message.thinkingBreaks ?? []
  const thinking = message.thinking

  // 无分段、无思考，或 thinking 与分段偏移对不上：走原布局。
  const lastBreak = breaks[breaks.length - 1]
  if (!thinking || !lastBreak || lastBreak.offset > thinking.length) {
    return (
      <>
        {thinking !== undefined || (message.thinkingChars ?? 0) > 0 || message.thinkingRedacted ? (
          <ThinkingBlock message={message} streaming={streaming} busy={busy} onLoad={onLoad} />
        ) : null}
        <ToolStepsBlock
          steps={toolSteps}
          streaming={streaming}
          sessionId={sessionId}
          onOpenFile={onOpenFile}
        />
      </>
    )
  }

  const rows: React.JSX.Element[] = []
  let cursor = 0
  let segmentNo = 0
  const full = thinking
  breaks.forEach((entry, index) => {
    const segment = full.slice(cursor, entry.offset)
    if (segment.trim()) {
      segmentNo += 1
      rows.push(
        <ThinkingBlock
          key={`t-${index}`}
          message={message}
          streaming={streaming}
          busy={busy}
          onLoad={onLoad}
          segment={segment}
          segmentIndex={segmentNo}
        />,
      )
    }
    const from = entry.afterSteps
    const to = breaks[index + 1]?.afterSteps ?? toolSteps.length
    const slice = toolSteps.slice(from, Math.max(from, to))
    if (slice.length > 0) {
      rows.push(
        <ToolStepsBlock
          key={`s-${index}`}
          steps={slice}
          streaming={streaming}
          sessionId={sessionId}
          onOpenFile={onOpenFile}
        />,
      )
    }
    cursor = entry.offset
  })
  const tail = full.slice(cursor)
  if (tail.trim()) {
    segmentNo += 1
    rows.push(
      <ThinkingBlock
        key={`t-${breaks.length}`}
        message={message}
        streaming={streaming}
        busy={busy}
        onLoad={onLoad}
        segment={tail}
        segmentIndex={segmentNo}
      />,
    )
  }
  // 交错布局包一层：块之间画分割线，视觉上把「思考→工具→思考」读成一组。
  return (
    <div className="thinking-flow">
      {rows.map((row, index) =>
        index < rows.length - 1 ? (
          <Fragment key={`sep-${index}`}>
            {row}
            <hr className="thinking-flow-sep" aria-hidden="true" />
          </Fragment>
        ) : (
          row
        ),
      )}
    </div>
  )
}
