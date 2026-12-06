import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionTaskItem } from '@nioma/protocol'
import { Checkbox, confirm } from '../ui'

interface SessionTaskPanelProps {
  /** 当前会话；草稿态（还没建会话）没有计划可显示。 */
  sessionId: string | null
  /**
   * 有 run 在跑时为 true：chip 只读。正在执行的 turn 已经按旧计划在动作，
   * 这时改结构（勾步骤、清空）只会和它抢状态。
   */
  busy?: boolean
}

/**
 * 当前对话的步骤进度，显示在输入框上方。
 *
 * 与侧栏「待办」是两份数据：待办跟项目走、跨会话可见；这份只属于当前会话，
 * 用来回答「这次需求做到第几步」。折叠时只占一行，展开后才列全部步骤。
 */
export function SessionTaskPanel({ sessionId, busy = false }: SessionTaskPanelProps): React.JSX.Element | null {
  const [items, setItems] = useState<SessionTaskItem[]>([])
  const [open, setOpen] = useState(false)
  // 推送回调注册一次就够了，用 ref 取当前会话，避免每次切换会话重订阅。
  const sessionRef = useRef<string | null>(sessionId)
  sessionRef.current = sessionId

  const refresh = useCallback(async (): Promise<void> => {
    const id = sessionRef.current
    if (!id) {
      setItems([])
      return
    }
    try {
      const list = await window.nioma.session.tasks.list(id)
      // 拉取期间用户可能已经切走，别把上一个会话的步骤写进当前视图。
      if (sessionRef.current === id) setItems(list)
    } catch {
      if (sessionRef.current === id) setItems([])
    }
  }, [])

  useEffect(() => {
    setOpen(false)
    void refresh()
  }, [sessionId, refresh])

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

  const clearAll = async (): Promise<void> => {
    const id = sessionRef.current
    if (!id || busy) return
    // 清空是结构级、不可撤销的动作（计划被删后模型手里的 id 全部失效）。
    const ok = await confirm({
      title: '清空步骤计划？',
      content: '当前对话的步骤会全部删除，模型之后的步骤更新会失败，需要重新建计划。',
      okText: '清空',
      cancelText: '保留',
      tone: 'danger',
    })
    if (!ok) return
    await window.nioma.session.tasks.clear(id)
    await refresh()
  }

  if (items.length === 0) return null

  const completed = items.filter((item) => item.status === 'completed').length
  const current = items.find((item) => item.status === 'in_progress')

  return (
    <div className="task-progress">
      <button
        type="button"
        className="task-progress-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        title={open ? '收起步骤计划' : '展开步骤计划'}
      >
        <span className="task-progress-count">
          {completed}/{items.length}
        </span>
        <span className="task-progress-current">
          {current ? `正在做：${current.text}` : '没有进行中的步骤'}
        </span>
        <span className="task-progress-caret" aria-hidden="true">
          {open ? '▴' : '▾'}
        </span>
      </button>

      {open ? (
        <>
          <ul className="task-progress-list">
            {items.map((item) => (
              <li key={item.id} className={`task-progress-item ${item.status}`}>
                <Checkbox
                  checked={item.status === 'completed'}
                  disabled={busy}
                  onChange={() => void toggle(item)}
                  aria-label={`标记步骤：${item.text}`}
                >
                  <span className="task-progress-text">{item.text}</span>
                  {item.status === 'in_progress' ? (
                    <span className="task-progress-badge">进行中</span>
                  ) : null}
                  {item.status === 'blocked' ? (
                    <span className="task-progress-badge blocked">
                      {item.blockReason ? `受阻：${item.blockReason}` : '受阻'}
                    </span>
                  ) : null}
                </Checkbox>
              </li>
            ))}
          </ul>
          <div className="task-progress-foot">
            {busy ? <span className="task-progress-hint">运行中，步骤状态由 Agent 更新</span> : null}
            <button
              type="button"
              className="ghost task-progress-clear"
              disabled={busy}
              onClick={() => void clearAll()}
            >
              清空计划
            </button>
          </div>
        </>
      ) : null}
    </div>
  )
}
