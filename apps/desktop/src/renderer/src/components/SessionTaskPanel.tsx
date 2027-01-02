import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { SessionTaskItem } from '@nioma/protocol'
import { Checkbox } from '../ui'

interface SessionTaskPanelProps {
  /** 当前会话；草稿态（还没建会话）没有计划可显示。 */
  sessionId: string | null
  /**
   * 有 run 在跑时为 true：步骤只读。正在执行的 turn 已经按旧计划在动作，
   * 这时改结构只会和它抢状态。
   */
  busy?: boolean
}

/**
 * 当前对话的步骤进度，显示在输入框上方。
 *
 * 与侧栏「待办」是两份数据：待办跟项目走、跨会话可见；这份只属于当前会话，
 * 用来回答「这次需求做到第几步」。
 *
 * 展开的步骤浮层是绝对定位的，向上盖住消息区而不是把对话挤上去：阅读位置
 * 在悬停时移动一下，回来时上下文就断了，代价比遮住半屏更大。
 */
export function SessionTaskPanel({ sessionId, busy = false }: SessionTaskPanelProps): React.JSX.Element | null {
  const [items, setItems] = useState<SessionTaskItem[]>([])
  const [open, setOpen] = useState(false)
  const popId = useId()
  const closeTimer = useRef<number | null>(null)
  // 推送回调注册一次就够了，用 ref 取当前会话，避免每次切换会话重订阅。
  const sessionRef = useRef<string | null>(sessionId)
  sessionRef.current = sessionId

  const refreshVersion = useRef(0)
  const refresh = useCallback(async (): Promise<void> => {
    const version = ++refreshVersion.current
    const id = sessionRef.current
    if (!id) {
      setItems([])
      return
    }
    try {
      const list = await window.nioma.session.tasks.list(id)
      // 拉取期间用户可能已经切走，别把上一个会话的步骤写进当前视图。
      if (sessionRef.current === id && version === refreshVersion.current) setItems(list)
    } catch {
      if (sessionRef.current === id && version === refreshVersion.current) setItems([])
    }
  }, [])

  useEffect(() => {
    setOpen(false)
    void refresh()
  }, [sessionId, refresh])

  // 运行结束时补拉一次，覆盖遗漏的进度推送。
  const wasBusy = useRef(busy)
  useEffect(() => {
    if (wasBusy.current && !busy) void refresh()
    wasBusy.current = busy
  }, [busy, refresh])

  // 收起延迟一点：鼠标从 chip 移到浮层上的那一瞬会穿过一个不属于任何可点击
  // 元素的窄缝，立刻判成“移出”就会闪。留出一小段宽限，真的移开才收。
  const cancelClose = useCallback((): void => {
    if (closeTimer.current === null) return
    window.clearTimeout(closeTimer.current)
    closeTimer.current = null
  }, [])

  const closeSoon = useCallback((): void => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setOpen(false)
    }, 120)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  useEffect(() => {
    const off = window.nioma.session.tasks.onProgress((progress) => {
      if (progress.sessionId === sessionRef.current) void refresh()
    })
    return off
  }, [refresh])

  const toggle = async (item: SessionTaskItem): Promise<void> => {
    const id = sessionRef.current
    if (!id || busy) return
    const next = item.status === 'completed' ? 'pending' : 'completed'
    try {
      await window.nioma.session.tasks.setStatus(id, item.id, next)
    } finally {
      // 服务端可能同时降级其它进行中项，所以整表重新拉一次而不是本地改。
      await refresh()
    }
  }

  if (items.length === 0) return null

  const completed = items.filter((item) => item.status === 'completed').length
  const current = items.find((item) => item.status === 'in_progress')

  // 全部做完就收起，不管 run 是否还在跑。
  //
  // 否则会出现「任务早就完成了，输入框上方还挂着 5/5 没有进行中的步骤」——
  // 那条东西的价值是显示进度，进度完了它只是噪音。此前这里还要求 !busy：
  // 一旦会话状态因事件丢失等原因卡在 running/streaming（composer 只锁
  // streaming，用户仍能发消息），气泡就永远满足不了收起条件。全绿的旧计划
  // 在 run 里没有任何可展示的进度，运行状态由时钟卡片承担，这里直接收起；
  // 之后模型建了新计划，chip 会随推送重新出现，不会丢失可见性。
  // 未完成/受阻时保留，因为那正是需要用户看见的部分。
  if (completed === items.length) return null

  return (
    <div
      className="task-progress"
      onPointerEnter={() => {
        cancelClose()
        setOpen(true)
      }}
      onPointerLeave={(event) => {
        // 鼠标从 chip 移到浮层上时仍在这段子树里，不能算移出。
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        closeSoon()
      }}
      onFocus={() => {
        cancelClose()
        setOpen(true)
      }}
      onBlur={(event) => {
        // 焦点在 chip 和浮层内部移动不算离开，只有真正走出这段子树才收起。
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        closeSoon()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation()
          cancelClose()
          setOpen(false)
        }
      }}
    >
      <button
        type="button"
        className="task-progress-head"
        aria-expanded={open}
        aria-controls={popId}
        onPointerEnter={() => {
          cancelClose()
          setOpen(true)
        }}
        onClick={() => {
          cancelClose()
          setOpen((value) => !value)
        }}
        title={open ? '收起步骤计划' : '展开步骤计划'}
      >
        <span className="task-progress-count">
          {completed}/{items.length}
        </span>
        <span className="task-progress-current">
          {current ? `${busy ? '正在做' : '上次进行到'}：${current.text}` : '没有进行中的步骤'}
        </span>
        <span className="task-progress-caret" aria-hidden="true">
          {open ? '▴' : '▾'}
        </span>
      </button>

      <div className="task-progress-pop" id={popId} data-open={open}>
        <div className="task-progress-card">
          <ul className="task-progress-list">
            {items.map((item) => (
              <li key={item.id} className={`task-progress-item ${item.status}`}>
                <Checkbox
                  checked={item.status === 'completed'}
                  disabled={busy}
                  onChange={() => void toggle(item)}
                  aria-label={`标记步骤：${item.text}`}
                >
                  <span className="task-progress-text" title={item.text}>
                    {item.text}
                  </span>
                  {item.status === 'in_progress' ? (
                    <span className="task-progress-badge">{busy ? '进行中' : '上次进行到'}</span>
                  ) : null}
                  {item.status === 'blocked' ? (
                    <span className="task-progress-badge blocked" title={item.blockReason ?? undefined}>
                      {item.blockReason ? `受阻：${item.blockReason}` : '受阻'}
                    </span>
                  ) : null}
                </Checkbox>
              </li>
            ))}
          </ul>
          {busy ? (
            <div className="task-progress-foot">
              <span className="task-progress-hint">运行中，步骤状态由 Agent 更新</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}
