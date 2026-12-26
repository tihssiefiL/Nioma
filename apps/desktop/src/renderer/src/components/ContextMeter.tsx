import { useEffect, useId, useReducer, useRef } from 'react'
import type { ContextUsage, Usage } from '@nioma/protocol'
import { Portal } from '../ui'
import { useAnchoredPosition } from '../ui/hooks'
import { message } from '../atoms/message-atoms'
import { updateSessionChat } from '../atoms/chat-atoms'
import { setCompacting, setContext } from '../lib/chat-reducer'
import type { CompactionSummary } from '../lib/chat-reducer'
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

function formatAmount(value: number): string {
  return value > 0 && value < 0.0001 ? value.toPrecision(3) : value.toFixed(4)
}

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

/** 压缩前后对比文案；面板里让它单独占一行，数字右对齐。 */
function describeCompaction(summary: CompactionSummary): {
  before: string
  after: string
  saved: string
} {
  const formatter = new Intl.NumberFormat('zh-CN')
  const before = formatter.format(summary.tokensBefore)
  const after = summary.tokensAfter === null ? '未知' : formatter.format(summary.tokensAfter)
  const saved =
    summary.tokensAfter !== null && summary.tokensBefore > 0
      ? `省 ${Math.round((1 - summary.tokensAfter / summary.tokensBefore) * 100)}%`
      : ''
  return { before, after, saved }
}

export function ContextMeter({
  sessionId,
  context,
  usage,
  compacting,
  notice,
  error,
  lastCompaction,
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
  /** 最近一次成功压缩的前后规模（面板与提示共用）。 */
  lastCompaction?: CompactionSummary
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
  const panelRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<number | null>(null)

  // 面板 portal 到 body、fixed 定位：绝对定位版本会被输入框引用行等
  // 后出现的同层浮层（不同 stacking context）盖住，z-index 提不上去。
  //
  // 以圆环按钮为中心水平居中；靠近窗口边缘时 hook 会夹紧回可视区。
  const panelPosition = useAnchoredPosition({
    open: panelOpen,
    triggerRef: mainRef,
    popupRef: panelRef,
    placement: 'bottom-center',
    gap: 8,
    minWidth: 268,
    maxWidth: 280,
    maxHeight: 440,
    viewportPadding: 12,
  })

  const cancelClose = (): void => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  useEffect(() => cancelClose, [])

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

  // Switching sessions hides the panel: it would describe the wrong chat.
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

  // 旧日志只有 SDK 的美元金额。新日志用 null 明确标记无法可靠计价。
  const billing = usage?.billing === undefined && usage?.cost && usage.cost > 0
    ? { source: 'catalog', currency: 'USD', amount: usage.cost, upperBound: undefined }
    : usage?.billing
  const promptTokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0
  const hitRate = usage && promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : null
  const tokensLabel =
    context && context.tokens !== null ? tokenFormatter.format(context.tokens) : '未知'

  const compactionText = lastCompaction ? describeCompaction(lastCompaction) : null

  return (
    <div className="context-meter" data-tone={tone} data-compacting={compacting ? 'true' : 'false'}>
      <div
        className="context-meter-main"
        ref={mainRef}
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
            bubble would only overlap it. The button keeps its own aria-label. */}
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
        >
          <ContextRing percent={percent} />
          {/* The compact action lives inside the panel, so the row itself has
              to carry the in-flight state. The ring doubles as the spinner:
              a horizontal bar here would change the row width mid-compaction
              and the panel above it would jitter left and right. */}
          <span className="context-meter-label">
            {compacting
              ? '压缩中…'
              : `上下文 ${percent === null ? '—' : `${percent.toFixed(percent >= 10 ? 0 : 1)}%`}`}
          </span>
        </button>
        <Portal>
          <div
            className="context-pop"
            id={panelId}
            role="dialog"
            aria-label="上下文用量"
            ref={panelRef}
            data-open={panelOpen ? 'true' : 'false'}
            style={panelPosition}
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
          >
          <div className="context-pop-row context-pop-head">
            <span>上下文窗口{usage?.live ? ' · 实时' : ''}</span>
            <span>
              {usage?.live && context?.tokens != null ? '≈' : ''}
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
          {compactionText && lastCompaction ? (
            <div className="context-pop-row context-pop-compaction">
              <span>{lastCompaction.auto ? '自动压缩' : '上次压缩'}</span>
              <span>
                {compactionText.before} → {compactionText.after}
                {compactionText.saved ? ` · ${compactionText.saved}` : ''}
              </span>
            </div>
          ) : null}
          {usage ? (
            <>
              <div className="context-pop-row">
                <span>本轮输入{usage.estimated ? '（预估）' : ''}</span>
                <span>{tokenFormatter.format(usage.input)}</span>
              </div>
              <div className="context-pop-row">
                <span>本轮输出{usage.estimated ? '（预估）' : ''}</span>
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
                <span>本轮合计{usage.estimated ? '（预估）' : ''}</span>
                <span>{tokenFormatter.format(usage.total)}</span>
              </div>
              {usage.reasoning !== undefined && (
                <div className="context-pop-row muted">
                  <span>思考输出</span>
                  <span>{usage.reasoningEstimated ? '≈' : ''}{tokenFormatter.format(usage.reasoning)}</span>
                </div>
              )}
              {usage.toolCallEstimate !== undefined && (
                <div className="context-pop-row muted">
                  <span>工具调用 · 输出</span>
                  <span>≈{tokenFormatter.format(usage.toolCallEstimate)}</span>
                </div>
              )}
              {usage.toolResultEstimate !== undefined && (
                <div className="context-pop-row muted">
                  <span>工具返回 · 内容量</span>
                  <span>≈{tokenFormatter.format(usage.toolResultEstimate)}</span>
                </div>
              )}
              {(usage.toolCallEstimate || usage.toolResultEstimate) ? (
                <div className="context-pop-row muted">工具返回按原文估算一次，随请求计入输入。</div>
              ) : null}
              {billing && (
                <div className="context-pop-row">
                  <span>{billing.source === 'reported' ? '渠道返回费用' :
                    billing.source === 'official' ? '官方价预估' : '目录价预估'}</span>
                  <span>
                    {formatAmount(billing.amount)}
                    {billing.upperBound !== undefined && `–${formatAmount(billing.upperBound)}`}
                    {' '}{billing.currency}
                  </span>
                </div>
              )}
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
          </div>
          </div>
        </Portal>
      </div>
    </div>
  )
}
