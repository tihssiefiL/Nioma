import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSetAtom } from 'jotai'
import { executionRecordsTickAtom } from '../atoms/ui-atoms'
import type {
  ExecutionRecordExportOptions,
  ExecutionTimeline,
  TimelineEventDetail,
  TimelineEventKind,
  TimelineEventStatus,
  TimelineEventSummary,
} from '@nioma/protocol'
import { Button, Checkbox, Drawer, Input, Modal, Select, confirm, notify } from '../ui'
import { RequestDetailPanel, type RequestTabView } from './ExecutionRequestPanel'
import {
  costSourceLabel,
  eventStatusLabel,
  formatCost,
  formatDuration,
  formatEventDateTime,
  formatEventTime,
  formatPercent,
  formatTokens,
  omissionReasonLabel,
  omissionReasonShort,
} from '../lib/execution-format'

const EVENT_KIND_META: Record<TimelineEventKind, { label: string; color: string; path: string }> = {
  user_input: {
    label: '用户输入',
    color: 'var(--accent)',
    path: 'M4 5h16v11H9l-5 4z',
  },
  context_build: {
    label: '上下文构建',
    color: 'var(--info-soft-text)',
    path: 'M12 3 3 8l9 5 9-5-9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
  },
  system_prompt: {
    label: '系统提示词组装',
    color: 'var(--state-blocked)',
    path: 'M6 3h9l4 4v14H6zM15 3v5h5M9 12h6M9 16h6',
  },
  model_request: {
    label: '模型请求',
    color: 'var(--state-running)',
    path: 'M4 12h15M13 7l5 5-5 5',
  },
  thinking: {
    label: '思考内容',
    color: 'var(--code-literal)',
    path: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3 11v2h6v-2a6 6 0 0 0-3-11Z',
  },
  model_response: {
    label: '模型回复',
    color: 'var(--state-completed)',
    path: 'M4 5h16v11H9l-5 4zM8 9h8M8 12h5',
  },
  tool_call: {
    label: '工具调用与结果',
    color: 'var(--accent)',
    path: 'M14 4l6 6-4 4-6-6zM3 21l7-7M10 10l4 4',
  },
  file_change: {
    label: '文件修改',
    color: 'var(--state-completed)',
    path: 'M6 3h9l4 4v14H6zM15 3v5h5M9 14l2 2 4-4',
  },
  compaction: {
    label: '上下文压缩',
    color: 'var(--warn)',
    path: 'M5 8h14M5 16h14M8 5l4 4M16 5l-4 4M8 19l4-4M16 19l-4-4',
  },
  interaction: {
    label: '审批与用户交互',
    color: 'var(--warn)',
    path: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18ZM12 8v5M12 16h.01',
  },
  retry: {
    label: '重试与异常响应',
    color: 'var(--warn)',
    path: 'M4 12a8 8 0 0 1 14-5l2 2M20 4v5h-5M20 12a8 8 0 0 1-14 5l-2-2M4 20v-5h5',
  },
  error: {
    label: '异常',
    color: 'var(--state-failed)',
    path: 'M12 3l10 18H2L12 3ZM12 9v5M12 17h.01',
  },
  cancel: {
    label: '取消',
    color: 'var(--state-blocked)',
    path: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18ZM8 8l8 8M16 8l-8 8',
  },
  run_end: {
    label: '本轮执行结束',
    color: 'var(--text-muted)',
    path: 'M5 4v16M5 4h12l-2 4 2 4H5',
  },
}

const EVENT_KIND_OPTIONS = (Object.keys(EVENT_KIND_META) as TimelineEventKind[]).map((kind) => ({
  value: kind,
  label: EVENT_KIND_META[kind].label,
}))

type DetailEntry = TimelineEventDetail | 'loading' | 'error' | null | undefined

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function copyText(text: string, title = '已复制'): Promise<void> {
  try {
    await window.nioma.clipboard.write(text)
    notify.success({ title })
  } catch {
    notify.error({ title: '复制失败' })
  }
}

function TimelineGlyph({ kind }: { kind: TimelineEventKind }): React.JSX.Element {
  const meta = EVENT_KIND_META[kind]
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={meta.path} />
    </svg>
  )
}

function EventStatusBadge({ status }: { status: TimelineEventStatus }): React.JSX.Element {
  return <span className={`exec-status-badge status-${status}`}>{eventStatusLabel(status)}</span>
}

function EventDetailPanel({
  detail,
  loading,
  failed,
  onOpenRequest,
}: {
  detail: TimelineEventDetail | null | undefined
  loading: boolean
  failed: boolean
  onOpenRequest: (requestId: number, view: RequestTabView) => void
}): React.JSX.Element {
  if (loading) return <p role="status">正在读取事件详情…</p>
  if (failed) return <p role="alert" className="exec-error">事件详情读取失败。</p>
  if (!detail) return <p className="muted">该事件没有更多详情。</p>
  const requestId = detail.requestId ?? detail.event.requestId
  const preferredView: RequestTabView =
    detail.event.kind === 'system_prompt'
      ? 'sources'
      : detail.event.kind === 'thinking' || detail.event.kind === 'model_response'
        ? 'response'
        : 'messages'
  return (
    <div className="exec-event-detail-body">
      {detail.omittedReason ? (
        <p className="exec-note" role="status">
          {omissionReasonLabel(detail.omittedReason)}
        </p>
      ) : null}
      {detail.sections.length === 0 && !detail.omittedReason ? (
        <p className="muted">没有可展开的内容。</p>
      ) : (
        detail.sections.map((section, index) => (
          <section className="exec-detail-section" key={`${section.label}-${index}`}>
            <div className="exec-detail-head">
              <strong>
                {section.label}
                {section.truncated ? '（已截断）' : ''}
              </strong>
              <Button variant="ghost" onClick={() => void copyText(section.text, '已复制该段内容')}>
                复制
              </Button>
            </div>
            <pre className="exec-pre">{section.text}</pre>
          </section>
        ))
      )}
      {requestId !== undefined ? (
        <div className="exec-event-actions">
          <Button variant="ghost" onClick={() => onOpenRequest(requestId, preferredView)}>
            在模型请求中查看 #{requestId}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function SummaryBar({
  timeline,
}: {
  timeline: ExecutionTimeline | null | undefined
}): React.JSX.Element {
  const summary = timeline?.summary
  const status = timeline?.status
  const cards: Array<{ label: string; value: string }> = [
    { label: '总耗时', value: summary ? formatDuration(summary.totalDurationMs) : '—' },
    { label: '模型请求', value: summary ? `${summary.modelRequests} 次` : '—' },
    { label: '工具调用', value: summary ? `${summary.toolCalls} 次` : '—' },
    { label: '总 Token', value: summary ? formatTokens(summary.totalTokens) : '—' },
    { label: '缓存命中率', value: summary ? formatPercent(summary.cacheHitRate) : '—' },
    {
      label: '总费用',
      value: summary?.cost ? `${formatCost(summary.cost)}（${costSourceLabel(summary.cost.source)}）` : '—',
    },
  ]
  return (
    <div className="exec-summary">
      <div className="exec-summary-head">
        <span className={`exec-status-badge status-${status === 'done' ? 'ok' : status === 'failed' ? 'error' : status === 'running' ? 'running' : 'stopped'}`}>
          {status === 'done' ? '已完成' : status === 'failed' ? '失败' : status === 'stopped' ? '已停止' : status === 'running' ? '执行中' : '加载中'}
        </span>
        {timeline?.inputPreview ? (
          <span className="exec-summary-input" title={timeline.inputPreview}>
            输入：{timeline.inputPreview}
          </span>
        ) : null}
      </div>
      {summary?.efficiency ? (
        <div className="exec-summary-input">
          模型 {formatDuration(summary.efficiency.modelMs)} · 工具 {formatDuration(summary.efficiency.toolMs)}
          {' · '}交互等待 {formatDuration(summary.efficiency.interactionMs)}
          {summary.efficiency.loopWarnings > 0 ? ` · 重复探查提醒 ${summary.efficiency.loopWarnings} 次` : ''}
          {summary.efficiency.loopStopped ? ' · 已停止重复探查' : ''}
        </div>
      ) : null}
      <div className="exec-summary-cards">
        {cards.map((card) => (
          <div className="exec-summary-card" key={card.label}>
            <span className="exec-summary-card-label">{card.label}</span>
            <strong className="exec-summary-card-value">{card.value}</strong>
          </div>
        ))}
      </div>
    </div>
  )
}

export function ExecutionDetails({
  sessionId,
  runId,
  close,
}: {
  sessionId: string
  runId: string
  close: () => void
}): React.JSX.Element {
  const bumpRecords = useSetAtom(executionRecordsTickAtom)
  const [snapshot, setSnapshot] = useState<ExecutionTimeline | null | undefined>(undefined)
  const [loadError, setLoadError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  const [tab, setTab] = useState<'timeline' | 'requests'>('timeline')
  const [view, setView] = useState<RequestTabView>('messages')
  const [query, setQuery] = useState('')
  const [selectedKinds, setSelectedKinds] = useState<string[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [eventDetails, setEventDetails] = useState<Record<string, DetailEntry>>({})
  const detailsRef = useRef<Record<string, DetailEntry>>({})
  const inFlight = useRef<Set<string>>(new Set())
  const [selectedRequestId, setSelectedRequestId] = useState<number | null>(null)
  const [compareFrom, setCompareFrom] = useState<number | null>(null)
  const [compareTo, setCompareTo] = useState<number | null>(null)
  const [viewMode, setViewMode] = useState<'concise' | 'detailed'>('concise')
  const [missReason, setMissReason] = useState<string>('')
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<'markdown' | 'json'>('markdown')
  const [exportDetails, setExportDetails] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [visibleCount, setVisibleCount] = useState(200)
  const lastEventRef = useRef<HTMLLIElement | null>(null)

  useEffect(() => {
    detailsRef.current = eventDetails
  }, [eventDetails])

  // reset when target run changes (component may stay mounted while session switches)
  useEffect(() => {
    setSnapshot(undefined)
    setLoadError('')
    setTab('timeline')
    setView('messages')
    setQuery('')
    setSelectedKinds([])
    setExpanded(new Set())
    setEventDetails({})
    detailsRef.current = {}
    inFlight.current.clear()
    setSelectedRequestId(null)
    setCompareFrom(null)
    setCompareTo(null)
    setVisibleCount(200)
    setViewMode('concise')
    setMissReason('')
    setExportOpen(false)
    setBusyAction(false)
    setLoadingMore(false)
  }, [sessionId, runId])

  // poll snapshot while running; stop after final state
  useEffect(() => {
    let stale = false
    let timer: number | undefined
    const load = async () => {
      const api = window.nioma.agent.getExecutionTimeline
      if (!api) {
        if (!stale) setLoadError('执行详情接口不可用')
        return
      }
      try {
        const result = await api(sessionId, runId, { eventOffset: 0, eventLimit: 400 })
        if (stale) return
        setSnapshot(result)
        setLoadError('')
        if (result === null) {
          const status = await window.nioma.agent.getExecutionRecordStatus?.(sessionId, runId)
          if (!stale) {
            setMissReason(
              status && !status.exists
                ? omissionReasonLabel(status.reason ?? 'not_recorded')
                : '',
            )
          }
          timer = window.setTimeout(load, 800)
        } else {
          setMissReason('')
          if (result.status === 'running') {
            timer = window.setTimeout(load, 800)
          }
        }
      } catch (error) {
        if (stale) return
        setLoadError(errorText(error))
        timer = window.setTimeout(load, 1500)
      }
    }
    void load()
    return () => {
      stale = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [sessionId, runId, reloadTick])

  async function loadMoreEvents(): Promise<void> {
    if (!snapshot || loadingMore) return
    const api = window.nioma.agent.getExecutionTimeline
    if (!api) return
    setLoadingMore(true)
    try {
      const next = await api(sessionId, runId, {
        eventOffset: snapshot.events.length,
        eventLimit: Math.max(200, snapshot.eventsLimit ?? 400),
      })
      if (!next) return
      setSnapshot((prev) => {
        if (!prev) return next
        const known = new Set(prev.events.map((event) => event.id))
        return {
          ...next,
          events: [...prev.events, ...next.events.filter((event) => !known.has(event.id))],
        }
      })
    } catch (error) {
      setLoadError(errorText(error))
    } finally {
      setLoadingMore(false)
    }
  }

  async function deleteCurrentRun(): Promise<void> {
    if (busyAction) return
    const ok = await confirm({
      title: '删除本轮执行记录？',
      content: '将删除本轮的执行时间线、详细正文与统计。不会删除对话消息，也不会影响正在运行的任务。此操作不可恢复。',
      okText: '删除记录',
      cancelText: '取消',
      tone: 'danger',
    })
    if (!ok) return
    setBusyAction(true)
    try {
      const deleted = await window.nioma.agent.deleteExecutionRecord?.(sessionId, runId)
      notify.success({ title: deleted ? '已删除本轮执行记录' : '未找到可删除的执行记录' })
      bumpRecords((tick) => tick + 1)
      close()
    } catch (error) {
      notify.error({ title: '删除执行记录失败', description: errorText(error) })
    } finally {
      setBusyAction(false)
    }
  }

  async function saveExport(): Promise<void> {
    if (busyAction) return
    setBusyAction(true)
    try {
      const options: ExecutionRecordExportOptions = {
        format: exportFormat,
        includeDetails: exportDetails,
      }
      const result = await window.nioma.agent.saveExecutionRecordExport?.(sessionId, runId, options)
      if (result?.saved) {
        notify.success({ title: '已导出执行报告', description: result.path })
        setExportOpen(false)
      }
    } catch (error) {
      notify.error({ title: '导出失败', description: errorText(error) })
    } finally {
      setBusyAction(false)
    }
  }

  const loadEventDetail = useCallback(
    async (eventId: string) => {
      const api = window.nioma.agent.getTimelineEvent
      if (!api) return
      const cached = detailsRef.current[eventId]
      if (cached !== undefined && cached !== null && cached !== 'error') return
      if (inFlight.current.has(eventId)) return
      inFlight.current.add(eventId)
      setEventDetails((prev) => ({ ...prev, [eventId]: 'loading' }))
      try {
        const result = await api(sessionId, runId, eventId)
        setEventDetails((prev) => ({ ...prev, [eventId]: result }))
      } catch {
        setEventDetails((prev) => ({ ...prev, [eventId]: 'error' }))
      } finally {
        inFlight.current.delete(eventId)
      }
    },
    [sessionId, runId],
  )

  const events = snapshot?.events ?? []
  const requests = snapshot?.requests ?? []
  const requestIdsKey = requests.map((request) => request.id).join(',')

  useEffect(() => {
    if (requests.length === 0) return
    const lastId = requests[requests.length - 1]!.id
    setSelectedRequestId((prev) =>
      prev != null && requests.some((request) => request.id === prev) ? prev : lastId,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestIdsKey])

  useEffect(() => {
    if (selectedRequestId == null) return
    setCompareTo(selectedRequestId)
    const previous = requests
      .filter((request) => request.id < selectedRequestId)
      .sort((a, b) => b.id - a.id)[0]
    setCompareFrom(previous?.id ?? selectedRequestId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRequestId, requestIdsKey])

  useEffect(() => {
    setVisibleCount(200)
  }, [query, selectedKinds, sessionId, runId])

  const filteredEvents = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return events.filter((event) => {
      if (selectedKinds.length > 0 && !selectedKinds.includes(event.kind)) return false
      if (!needle) return true
      const haystack = [
        event.label,
        event.summary,
        event.kind,
        EVENT_KIND_META[event.kind].label,
        event.toolCallId ?? '',
        event.requestId != null ? `请求 ${event.requestId}` : '',
      ]
        .join(' ')
        .toLowerCase()
      if (haystack.includes(needle)) return true
      const detail = eventDetails[event.id]
      if (detail && typeof detail === 'object') {
        return detail.sections.some(
          (section) =>
            section.label.toLowerCase().includes(needle) || section.text.toLowerCase().includes(needle),
        )
      }
      return false
    })
  }, [events, selectedKinds, query, eventDetails])

  const displayedEvents = useMemo(
    () => (filteredEvents.length > visibleCount ? filteredEvents.slice(-visibleCount) : filteredEvents),
    [filteredEvents, visibleCount],
  )

  async function toggleEvent(event: TimelineEventSummary): Promise<void> {
    if (!event.hasDetail) return
    const open = expanded.has(event.id)
    if (open) {
      setExpanded((prev) => {
        const next = new Set(prev)
        next.delete(event.id)
        return next
      })
      return
    }
    setExpanded((prev) => new Set(prev).add(event.id))
    await loadEventDetail(event.id)
  }

  async function expandAll(): Promise<void> {
    const ids = filteredEvents.filter((event) => event.hasDetail).map((event) => event.id)
    setExpanded((prev) => {
      const next = new Set(prev)
      for (const event of filteredEvents) if (event.hasDetail) next.add(event.id)
      return next
    })
    const missing = ids.filter((id) => {
      const cached = detailsRef.current[id]
      return cached === undefined || cached === null || cached === 'error'
    })
    let index = 0
    const worker = async (): Promise<void> => {
      while (index < missing.length) {
        const id = missing[index]
        index += 1
        if (id) await loadEventDetail(id)
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, missing.length) }, () => worker()))
  }

  function collapseAll(): void {
    setExpanded(new Set())
  }

  function locateLatest(): void {
    lastEventRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }

  function openRequest(requestId: number, targetView: RequestTabView = 'messages'): void {
    setSelectedRequestId(requestId)
    setView(targetView)
    setTab('requests')
  }

  function handleViewChange(next: RequestTabView): void {
    setView(next)
  }

  const timelineLoading = snapshot === undefined && !loadError

  return (
    <>
      <Drawer
        open
        title="执行详情"
        size="min(860px, 96vw)"
        onClose={close}
        description="按实际发生时间展示本轮执行记录。数据仅保存在本机（正文本地加密），不进入会话日志，不上传或同步；缺失的正文会明确说明原因，不会通过当前配置重新拼装历史请求。"
      >
        <div className="exec-drawer">
          <SummaryBar timeline={snapshot} />
          {loadError ? (
            <p role="alert" className="exec-error">
              读取执行记录失败：{loadError}
            </p>
          ) : null}
          {snapshot?.record?.recovered ? (
            <p className="exec-note" role="status">
              应用异常退出后已从最近保存点恢复本轮记录；未保存的尾部事件不会凭空补全。
            </p>
          ) : null}
          {snapshot?.record ? (
            <div className="exec-record-notes">
              {snapshot.record.requestBodies !== 'recorded' ? (
                <p className="exec-note">
                  请求正文：
                  {omissionReasonLabel(
                    snapshot.record.requestBodies === 'purged'
                      ? 'purged'
                      : snapshot.record.requestBodies === 'unavailable'
                        ? 'protected_unavailable'
                        : 'request_body_disabled',
                  )}
                </p>
              ) : null}
              {snapshot.record.responseBodies !== 'recorded' ? (
                <p className="exec-note">
                  响应正文：
                  {omissionReasonLabel(
                    snapshot.record.responseBodies === 'purged'
                      ? 'purged'
                      : snapshot.record.responseBodies === 'unavailable'
                        ? 'protected_unavailable'
                        : 'response_body_disabled',
                  )}
                </p>
              ) : null}
              {snapshot.record.toolDetails !== 'recorded' ? (
                <p className="exec-note">
                  工具详情：
                  {omissionReasonLabel(
                    snapshot.record.toolDetails === 'purged'
                      ? 'purged'
                      : snapshot.record.toolDetails === 'unavailable'
                        ? 'protected_unavailable'
                        : 'tool_details_disabled',
                  )}
                </p>
              ) : null}
              {snapshot.record.note ? <p className="exec-note">{snapshot.record.note}</p> : null}
            </div>
          ) : null}
          {snapshot?.truncated ? (
            <p className="exec-note">事件或请求数量较多，已按单条记录上限省略最早的部分记录。</p>
          ) : null}

          <div className="exec-main-tabs">
            <div className="exec-view-mode" role="group" aria-label="查看层级">
              <Button
                variant={viewMode === 'concise' ? 'primary' : 'ghost'}
                aria-pressed={viewMode === 'concise'}
                onClick={() => {
                  setViewMode('concise')
                  if (tab === 'requests') setTab('timeline')
                }}
              >
                简洁视图
              </Button>
              <Button
                variant={viewMode === 'detailed' ? 'primary' : 'ghost'}
                aria-pressed={viewMode === 'detailed'}
                onClick={() => setViewMode('detailed')}
              >
                详细视图
              </Button>
            </div>
            <div role="tablist" aria-label="执行详情页签" className="exec-tab-group">
              <Button
                variant={tab === 'timeline' ? 'primary' : 'ghost'}
                role="tab"
                aria-selected={tab === 'timeline'}
                aria-pressed={tab === 'timeline'}
                onClick={() => setTab('timeline')}
              >
                时间线{snapshot ? ` · ${snapshot.eventsTotal ?? events.length}` : ''}
              </Button>
              {viewMode === 'detailed' ? (
                <Button
                  variant={tab === 'requests' ? 'primary' : 'ghost'}
                  role="tab"
                  aria-selected={tab === 'requests'}
                  aria-pressed={tab === 'requests'}
                  onClick={() => setTab('requests')}
                >
                  模型请求{snapshot && requests.length > 0 ? ` · ${requests.length}` : ''}
                </Button>
              ) : null}
            </div>
            <span className="exec-run-id" title={runId}>
              {snapshot
                ? `${formatEventDateTime(snapshot.startedAt)} · ${snapshot.finishedAt ? formatEventTime(snapshot.finishedAt) : '进行中'}`
                : timelineLoading
                  ? '正在读取…'
                  : ''}
            </span>
            <Button onClick={() => setReloadTick((tick) => tick + 1)}>刷新</Button>
            <Button variant="ghost" onClick={() => setExportOpen(true)} disabled={!snapshot}>
              导出报告
            </Button>
            <Button variant="danger" onClick={() => void deleteCurrentRun()} disabled={busyAction || !snapshot}>
              删除本轮
            </Button>
          </div>

        {tab === 'timeline' ? (
          <div className="exec-timeline-pane">
            {viewMode === 'detailed' ? (
            <div className="exec-toolbar">
              <Input
                size="sm"
                type="search"
                value={query}
                onChange={setQuery}
                placeholder="搜索事件摘要、标签或已加载详情"
                aria-label="搜索执行事件"
                className="exec-search"
              />
              <div className="exec-filter-select">
                <Select
                  multiple
                  clearable
                  searchable
                  size="sm"
                  aria-label="按事件类型筛选"
                  placeholder="全部事件类型"
                  value={selectedKinds}
                  options={EVENT_KIND_OPTIONS}
                  onChange={(value) => setSelectedKinds(value)}
                />
              </div>
              <Button variant="ghost" onClick={() => void expandAll()} disabled={filteredEvents.length === 0}>
                全部展开
              </Button>
              <Button variant="ghost" onClick={collapseAll} disabled={expanded.size === 0}>
                全部收起
              </Button>
              <Button variant="ghost" onClick={locateLatest} disabled={displayedEvents.length === 0}>
                定位最新事件
              </Button>
            </div>
            ) : null}
            <p className="exec-count muted">
              {selectedKinds.length > 0 || query.trim()
                ? `匹配 ${filteredEvents.length} / ${events.length} 条事件`
                : `共 ${events.length} 条事件`}
            </p>

            {loadError && snapshot === undefined ? null : timelineLoading ? (
              <p role="status">正在读取执行记录…</p>
            ) : snapshot === null ? (
              <p role="status">
                {missReason || '暂未找到本轮执行记录。执行刚开始时稍等片刻会自动刷新。'}
              </p>
            ) : events.length === 0 ? (
              <p>本轮暂无事件。</p>
            ) : filteredEvents.length === 0 ? (
              <p>没有符合筛选条件的事件。</p>
            ) : (
              <>
                {filteredEvents.length > displayedEvents.length ? (
                  <div className="exec-more">
                    <Button variant="ghost" onClick={() => setVisibleCount((count) => count + 200)}>
                      显示更早的 {Math.min(200, filteredEvents.length - displayedEvents.length)} 条事件
                    </Button>
                    <span className="muted">
                      已显示最近 {displayedEvents.length} / {filteredEvents.length} 条（较早事件默认收起）
                    </span>
                  </div>
                ) : null}
                <ol className="exec-timeline" aria-label="执行时间线">
                  {displayedEvents.map((event, index) => {
                    const meta = EVENT_KIND_META[event.kind]
                    const open = expanded.has(event.id)
                    const detailState = eventDetails[event.id]
                    const isLast = index === displayedEvents.length - 1
                    return (
                      <li
                        key={event.id}
                        ref={isLast ? lastEventRef : undefined}
                        className={`exec-event kind-${event.kind} status-${event.status}`}
                        data-event-kind={event.kind}
                      >
                        <div className="exec-event-rail" aria-hidden="true">
                          <span className="exec-event-icon" style={{ color: meta.color }}>
                            <TimelineGlyph kind={event.kind} />
                          </span>
                          <span className="exec-event-line" />
                        </div>
                        <div className="exec-event-main">
                          <button
                            type="button"
                            className="exec-event-head"
                            aria-expanded={viewMode === 'detailed' && open}
                            disabled={viewMode !== 'detailed' || !event.hasDetail}
                            onClick={() => void toggleEvent(event)}
                          >
                            <span className="exec-event-title">
                              <span className="exec-event-label">{event.label}</span>
                              <span className="exec-event-summary">{event.summary}</span>
                            </span>
                            <span className="exec-event-meta">
                              {event.parallel ? <span className="exec-tag">并行</span> : null}
                              <time dateTime={new Date(event.startedAt).toISOString()}>
                                {formatEventTime(event.startedAt)}
                              </time>
                              {event.durationMs != null ? (
                                <span className="exec-event-duration">{formatDuration(event.durationMs)}</span>
                              ) : null}
                              <EventStatusBadge status={event.status} />
                              {!event.hasDetail && event.detailOmittedReason ? (
                                <span
                                  className="exec-tag exec-omitted-tag"
                                  title={omissionReasonLabel(event.detailOmittedReason)}
                                >
                                  {omissionReasonShort(event.detailOmittedReason)}
                                </span>
                              ) : null}
                              {viewMode === 'detailed' && event.hasDetail ? (
                                <span className="exec-chevron" aria-hidden="true">
                                  {open ? '▾' : '▸'}
                                </span>
                              ) : null}
                            </span>
                          </button>
                          {viewMode === 'detailed' && open ? (
                            <div className="exec-event-detail">
                              <EventDetailPanel
                                detail={typeof detailState === 'object' ? detailState : null}
                                loading={detailState === 'loading' || detailState === undefined}
                                failed={detailState === 'error'}
                                onOpenRequest={openRequest}
                              />
                            </div>
                          ) : null}
                        </div>
                      </li>
                    )
                  })}
                </ol>
                {snapshot?.eventsHasMore ? (
                  <div className="exec-more">
                    <Button
                      variant="ghost"
                      disabled={loadingMore}
                      onClick={() => void loadMoreEvents()}
                    >
                      {loadingMore ? '正在加载…' : '加载更多更晚的事件'}
                    </Button>
                    <span className="muted">
                      已加载 {events.length} / {snapshot.eventsTotal ?? events.length} 条事件
                    </span>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : snapshot ? (
          <RequestDetailPanel
            sessionId={sessionId}
            runId={runId}
            requests={requests}
            selectedRequestId={selectedRequestId}
            onSelectRequest={setSelectedRequestId}
            view={view}
            onView={handleViewChange}
            compareFrom={compareFrom}
            compareTo={compareTo}
            onCompareFrom={setCompareFrom}
            onCompareTo={setCompareTo}
            snapshot={snapshot}
          />
        ) : timelineLoading ? (
          <p role="status">正在读取执行记录…</p>
        ) : (
          <p>暂未找到本轮执行记录，无法查看模型请求。</p>
        )}
      </div>
    </Drawer>
    <Modal
      open={exportOpen}
      onClose={() => setExportOpen(false)}
      title="导出执行报告"
      size="sm"
      footer={
        <div className="ui-modal-actions">
          <Button variant="ghost" onClick={() => setExportOpen(false)} disabled={busyAction}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void saveExport()} disabled={busyAction}>
            {busyAction ? '正在导出…' : '选择保存位置'}
          </Button>
        </div>
      }
    >
      <div className="exec-export-dialog">
        <p>
          导出前请确认内容范围：默认只包含执行摘要、事件概要与统计信息；开启「包含详细正文」后会额外包含已记录的请求、响应、工具详情与提示词来源，可能包含项目源码、文件内容与对话历史。
        </p>
        <p className="exec-note">
          导出内容会再次脱敏，认证凭据与媒体二进制不会出现在报告中；未记录或已清理的正文会明确标注原因，不会伪造。
        </p>
        <div className="setting-row">
          <div className="setting-row-text">
            <div className="setting-row-title">导出格式</div>
          </div>
          <div className="setting-row-actions">
            <Select
              aria-label="导出格式"
              value={exportFormat}
              options={[
                { value: 'markdown', label: 'Markdown 报告' },
                { value: 'json', label: 'JSON 数据' },
              ]}
              onChange={(value) => setExportFormat(value === 'json' ? 'json' : 'markdown')}
            />
          </div>
        </div>
        <Checkbox
          checked={exportDetails}
          onChange={setExportDetails}
        >
          包含详细正文（可能含项目源码、文件内容、对话历史与工具输出）
        </Checkbox>
      </div>
    </Modal>
    </>
  )
}

