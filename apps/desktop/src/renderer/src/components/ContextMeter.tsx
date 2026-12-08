import { useEffect, useId, useReducer, useRef } from 'react'
import type { ContextUsage, Usage } from '@nioma/protocol'
import { message } from '../atoms/message-atoms'
import { updateSessionChat } from '../atoms/chat-atoms'
import { setCompacting, setContext } from '../lib/chat-reducer'
import {
  CLOSED_CONTEXT_PANEL,
  contextPanelReducer,
  isContextPanelOpen,
} from '../lib/context-panel'

const tokenFormatter = new Intl.NumberFormat('zh-CN')
/** Grace period after the pointer leaves before the panel closes (ms). */
const CLOSE_DELAY = 260
/** Ring geometry: one 18px SVG, 7.5px radius circle. */
const RING_RADIUS = 7.5
const RING_LENGTH = 2 * Math.PI * RING_RADIUS

function percentOf(context: ContextUsage | undefined): number | null {
  if (!context) return null
  if (context.percent !== null) return Math.max(0, Math.min(100, context.percent))
  if (context.tokens === null || context.contextWindow <= 0) return null
  return Math.max(0, Math.min(100, (context.tokens / context.contextWindow) * 100))
}

/** calm → warn → hot, so a nearly full window is visible without opening the popover. */
function toneOf(percent: number | null): 'idle' | 'calm' | 'warn' | 'hot' {
  if (percent === null) return 'idle'
  if (percent >= 85) return 'hot'
  if (percent >= 60) return 'warn'
  return 'calm'
}

function ContextRing({ percent }: { percent: number | null }): React.JSX.Element {
  const filled = percent === null ? 0 : (percent / 100) * RING_LENGTH
  return (
    <svg className="context-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <circle className="context-ring-track" cx="9" cy="9" r={RING_RADIUS} fill="none" strokeWidth="2.5" />
      <circle
        className="context-ring-value"
        cx="9"
        cy="9"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={`${filled} ${RING_LENGTH}`}
        transform="rotate(-90 9 9)"
      />
    </svg>
  )
}

export function ContextMeter({
  sessionId,
  context,
  usage,
  compacting,
  notice,
  error,
  disabled,
  canCompact,
}: {
  sessionId: string | null
  context?: ContextUsage
  /** Totals of the latest finished turn: the per-turn token/cache split. */
  usage?: Usage
  compacting: boolean
  notice: string
  error: string
  /** A run is in flight: compaction must not race it. */
  disabled: boolean
  canCompact: boolean
}): React.JSX.Element {
  const percent = percentOf(context)
  const tone = toneOf(percent)

  // The panel holds the numbers the user came for, so it must not vanish the
  // instant the pointer slips off: hover opens it, leaving closes it after a
  // grace delay, and a click pins it until the user dismisses it.
  const [panel, dispatchPanel] = useReducer(contextPanelReducer, CLOSED_CONTEXT_PANEL)
  const panelOpen = isContextPanelOpen(panel)
  const panelId = useId()
  const mainRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<number | null>(null)

  const cancelClose = (): void => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  useEffect(() => cancelClose, [])

  // A pinned panel closes on anything outside it.
  useEffect(() => {
    if (!panel.pinned) return

    const handlePointerDown = (event: PointerEvent): void => {
      if (mainRef.current?.contains(event.target as Node)) return
      dispatchPanel({ type: 'unpin' })
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [panel.pinned])

  // Escape dismisses the panel outright. Focus is released as well: a focused
  // trigger would otherwise hold the panel right back open.
  useEffect(() => {
    if (!panelOpen) return

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const active = document.activeElement
      if (active instanceof HTMLElement && mainRef.current?.contains(active)) active.blur()
      dispatchPanel({ type: 'reset' })
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [panelOpen])

  // Switching sessions hides a pinned panel: it would describe the wrong chat.
  useEffect(() => {
    cancelClose()
    dispatchPanel({ type: 'reset' })
  }, [sessionId])

  // The outcome of a manual compaction is a one-shot notice, not composer
  // furniture: surface it as a toast and keep this row to the ring + button.
  const ranCompaction = useRef(false)
  useEffect(() => {
    if (compacting) {
      ranCompaction.current = true
      return
    }
    if (!ranCompaction.current) return
    ranCompaction.current = false
    if (error) message.protocol(error)
    else if (notice) message.success(notice)
  }, [compacting, error, notice])

  // Restore the ring from the persisted transcript when a pane opens. Cheap:
  // the runtime only reads and estimates, it never calls the model.
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    void window.nioma.agent
      .context(sessionId)
      .then((result) => {
        if (cancelled || !result?.context) return
        updateSessionChat(sessionId, (state) => setContext(state, result.context))
      })
      .catch(() => {
        // No channel / no transcript yet: the ring falls back to turn usage.
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  async function compact(): Promise<void> {
    if (!sessionId || compacting || disabled) return
    updateSessionChat(sessionId, (state) => setCompacting(state, true))
    try {
      await window.nioma.agent.compact(sessionId)
    } catch (cause) {
      updateSessionChat(sessionId, (state) =>
        setCompacting(state, false, cause instanceof Error ? cause.message : '压缩上下文失败'),
      )
    }
  }

  const promptTokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0
  const hitRate = usage && promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : null
  const tokensLabel =
    context && context.tokens !== null ? tokenFormatter.format(context.tokens) : '未知'

  return (
    <div className="context-meter" data-tone={tone} data-compacting={compacting ? 'true' : 'false'}>
      <div
        className="context-meter-main"
        ref={mainRef}
        data-pinned={panel.pinned ? 'true' : 'false'}
        onMouseEnter={() => {
          cancelClose()
          dispatchPanel({ type: 'hover', value: true })
        }}
        onMouseLeave={() => {
          cancelClose()
          closeTimer.current = window.setTimeout(() => {
            closeTimer.current = null
            dispatchPanel({ type: 'hover', value: false })
          }, CLOSE_DELAY)
        }}
        onFocusCapture={() => {
          cancelClose()
          dispatchPanel({ type: 'focus', value: true })
        }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget
          if (next instanceof Node && mainRef.current?.contains(next)) return
          dispatchPanel({ type: 'focus', value: false })
        }}
      >
        {/* No tooltip here: hover/focus opens the panel immediately, so a
            bubble would only overlap it. The panel foot carries the same
            pin/unpin hint, and the button keeps its own aria-label. */}
        <button
          type="button"
          className="context-meter-trigger"
          aria-expanded={panelOpen}
          aria-controls={panelId}
          aria-busy={compacting}
          aria-label={
            compacting
              ? '正在压缩上下文'
              : `上下文用量：${percent === null ? '未知' : `${percent.toFixed(1)}%`}`
          }
          onClick={() => dispatchPanel({ type: 'togglePin' })}
        >
          <ContextRing percent={percent} />
          {/* The compact action lives inside the panel, so the row itself has
              to carry the in-flight state: swap the label and add a bar that
              stays visible once the pointer leaves the panel. */}
          <span className="context-meter-label">
            {compacting
              ? '压缩中…'
              : `上下文 ${percent === null ? '—' : `${percent.toFixed(percent >= 10 ? 0 : 1)}%`}`}
          </span>
          {compacting ? (
            <span className="context-progress" role="progressbar" aria-label="正在压缩上下文" />
          ) : null}
        </button>
        <div
          className="context-pop"
          id={panelId}
          role="dialog"
          aria-label="上下文用量"
          data-open={panelOpen ? 'true' : 'false'}
        >
          <div className="context-pop-row context-pop-head">
            <span>上下文窗口</span>
            <span>
              {tokensLabel}
              {context ? ` / ${tokenFormatter.format(context.contextWindow)}` : ''}
              {percent === null ? '' : ` · ${percent.toFixed(1)}%`}
            </span>
          </div>
          {context && context.tokens === null ? (
            <div className="context-pop-row muted">
              <span>压缩后需下一轮回复才能精确计数</span>
            </div>
          ) : null}
          {usage ? (
            <>
              <div className="context-pop-row">
                <span>本轮输入</span>
                <span>{tokenFormatter.format(usage.input)}</span>
              </div>
              <div className="context-pop-row">
                <span>本轮输出</span>
                <span>{tokenFormatter.format(usage.output)}</span>
              </div>
              <div className="context-pop-row">
                <span>缓存命中</span>
                <span>
                  {tokenFormatter.format(usage.cacheRead)}
                  {hitRate === null ? '' : `（${hitRate.toFixed(1)}%）`}
                </span>
              </div>
              <div className="context-pop-row">
                <span>缓存写</span>
                <span>{tokenFormatter.format(usage.cacheWrite)}</span>
              </div>
              <div className="context-pop-row">
                <span>本轮合计</span>
                <span>
                  {tokenFormatter.format(usage.total)}
                  {usage.cost ? ` · $${usage.cost.toFixed(4)}` : ''}
                </span>
              </div>
            </>
          ) : (
            <div className="context-pop-row muted">
              <span>本轮还没有用量记录</span>
            </div>
          )}
          <div className="context-pop-actions">
            {disabled || !canCompact ? (
              <p className="context-pop-hint">
                {disabled
                  ? '运行中不能压缩，等本轮结束或停止后再试'
                  : '当前会话还没有可压缩的对话'}
              </p>
            ) : null}
            <button
              type="button"
              className="ghost context-compact"
              disabled={disabled || compacting || !canCompact}
              onClick={() => void compact()}
            >
              {compacting ? '压缩中…' : '压缩上下文'}
            </button>
          </div>
          <div className="context-pop-foot">
            压缩只是把较早的对话摘要成一条记录，原始历史仍留在会话日志里。
            <span className="context-pop-pin-hint">
              {panel.pinned ? '面板已固定，点击圆环或按 Esc 关闭' : '点击圆环可固定面板，鼠标移开也不会关闭'}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
