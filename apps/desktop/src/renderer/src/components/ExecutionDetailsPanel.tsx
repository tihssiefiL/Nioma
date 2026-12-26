import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { ExecutionRecordListItem } from '@nioma/protocol'
import { Button } from '../ui'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import {
  executionAnchorAtom,
  executionDetailTargetAtom,
  executionRecordsTickAtom,
} from '../atoms/ui-atoms'
import {
  formatCost,
  formatDuration,
  formatEventDateTime,
  formatTokens,
} from '../lib/execution-format'

/** 每次拉取的条数；与主进程 list 的默认页大小保持一致。 */
const PAGE_SIZE = 50
/** 有运行中的记录时自动刷新间隔，跑完就停。 */
const POLL_MS = 2500

function statusMeta(status: ExecutionRecordListItem['status']): { label: string; className: string } {
  switch (status) {
    case 'done':
      return { label: '已完成', className: 'status-ok' }
    case 'failed':
      return { label: '失败', className: 'status-error' }
    case 'stopped':
      return { label: '已停止', className: 'status-stopped' }
    case 'running':
    default:
      return { label: '执行中', className: 'status-running' }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 执行详情面板：本会话各轮执行记录，按时间倒序（最新在前）列出。
 *
 * 一条记录给两个动作：查看详情（打开既有的全宽执行详情抽屉）与定位到对话
 * （跳到对应的助手消息并短暂高亮）。列表只是索引，不在这里承载时间线正文，
 * 避免把宽抽屉里的时间线和模型请求视图硬塞进窄侧栏。
 */
export function ExecutionDetailsPanel(): React.JSX.Element {
  const sessionId = useAtomValue(activeSessionIdAtom)
  const setTarget = useSetAtom(executionDetailTargetAtom)
  const setAnchor = useSetAtom(executionAnchorAtom)
  const recordsTick = useAtomValue(executionRecordsTickAtom)
  const [items, setItems] = useState<ExecutionRecordListItem[] | null>(null)
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setItems(null)
    setTotal(0)
    setHasMore(false)
    setError('')
    if (!sessionId) return
    const api = window.nioma.agent?.listExecutionRecords
    if (!api) {
      setItems([])
      setError('执行记录接口不可用')
      return
    }
    void api({ sessionId, offset: 0, limit: PAGE_SIZE })
      .then((result) => {
        if (cancelled) return
        setItems(result.items)
        setTotal(result.total)
        setHasMore(result.hasMore)
      })
      .catch((cause) => {
        if (cancelled) return
        setError(errorText(cause))
        setItems([])
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, refreshTick, recordsTick])

  const running = (items ?? []).filter((item) => item.status === 'running').length

  useEffect(() => {
    if (running === 0) return
    const timer = window.setTimeout(() => setRefreshTick((tick) => tick + 1), POLL_MS)
    return () => window.clearTimeout(timer)
  }, [running, refreshTick])

  async function loadMore(): Promise<void> {
    if (!sessionId || !items || loadingMore) return
    const api = window.nioma.agent?.listExecutionRecords
    if (!api) return
    setLoadingMore(true)
    try {
      const result = await api({ sessionId, offset: items.length, limit: PAGE_SIZE })
      setItems((previous) => {
        const known = new Set((previous ?? []).map((item) => item.runId))
        return [...(previous ?? []), ...result.items.filter((item) => !known.has(item.runId))]
      })
      setTotal(result.total)
      setHasMore(result.hasMore)
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoadingMore(false)
    }
  }

  if (!sessionId) {
    return (
      <div className="exec-panel">
        <p className="muted exec-panel-empty">先在左侧选一个会话。</p>
      </div>
    )
  }

  return (
    <div className="exec-panel">
      <div className="exec-panel-toolbar">
        <span className="muted exec-panel-meta">
          {items === null
            ? '正在读取执行记录…'
            : items.length === 0
              ? '还没有执行记录'
              : `共 ${total} 条记录${running > 0 ? ` · ${running} 条执行中` : ''}`}
        </span>
        <Button variant="ghost" onClick={() => setRefreshTick((tick) => tick + 1)} disabled={items === null}>
          刷新
        </Button>
      </div>
      {error ? (
        <p role="alert" className="exec-panel-error">
          读取执行记录失败：{error}
        </p>
      ) : null}
      {items === null ? (
        <p role="status" className="muted exec-panel-status">
          正在读取执行记录…
        </p>
      ) : null}
      {items !== null && items.length === 0 && !error ? (
        <p className="muted exec-panel-empty">
          本会话还没有执行记录。可在「设置 → 执行详情」开启或调整保留时间。
        </p>
      ) : null}
      {items && items.length > 0 ? (
        <div className="exec-record-list">
          {items.map((item) => {
            const meta = statusMeta(item.status)
            return (
              <article className="exec-record-row" key={`${item.sessionId}:${item.runId}`}>
                <div className="exec-record-row-head">
                  <span className={`exec-status-badge ${meta.className}`}>{meta.label}</span>
                  <span className="exec-record-time">{formatEventDateTime(item.startedAt)}</span>
                </div>
                <div className="exec-record-facts">
                  <span>耗时 {formatDuration(item.durationMs)}</span>
                  <span>请求 {item.modelRequests} 次</span>
                  <span>工具 {item.toolCalls} 次</span>
                  <span>Token {formatTokens(item.totalTokens)}</span>
                  <span>费用 {item.cost ? formatCost(item.cost) : '—'}</span>
                </div>
                <div className="exec-record-row-actions">
                  <Button
                    variant="ghost"
                    onClick={() => setTarget({ sessionId: item.sessionId, runId: item.runId })}
                  >
                    查看详情
                  </Button>
                  <Button variant="ghost" onClick={() => setAnchor(item.runId)}>
                    定位到对话
                  </Button>
                </div>
              </article>
            )
          })}
        </div>
      ) : null}
      {hasMore ? (
        <Button variant="ghost" onClick={() => void loadMore()} disabled={loadingMore}>
          {loadingMore ? '正在加载…' : '加载更多'}
        </Button>
      ) : null}
    </div>
  )
}
