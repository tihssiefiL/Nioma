import { useEffect, useState } from 'react'
import type {
  WorkerAuditEntry,
  WorkerPendingInteraction,
  WorkerProjectRequest,
  WorkerTaskEvent,
} from '@nioma/protocol'
import { Button, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

function formatAt(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false }).slice(5)
}

/**
 * 设置 → 外部接管：待处理交互、项目授权申请与操作审计。
 * 只展示脱敏后的元信息，不包含 Token、密钥或隐藏推理。
 */
export function WorkerAdminPanel(): React.JSX.Element {
  const [interactions, setInteractions] = useState<WorkerPendingInteraction[]>([])
  const [requests, setRequests] = useState<WorkerProjectRequest[]>([])
  const [audit, setAudit] = useState<WorkerAuditEntry[]>([])
  const [events, setEvents] = useState<WorkerTaskEvent[]>([])
  const [expanded, setExpanded] = useState<'audit' | 'events' | null>(null)
  const [error, setError] = useState('')

  async function refresh(): Promise<void> {
    try {
      const [nextInteractions, nextRequests, nextAudit, nextEvents] = await Promise.all([
        window.nioma.worker.listInteractions(),
        window.nioma.worker.listProjectRequests(),
        window.nioma.worker.listAudit({ limit: 100 }),
        window.nioma.worker.listEvents({ limit: 100 }),
      ])
      setInteractions(nextInteractions)
      setRequests(nextRequests)
      setAudit(nextAudit)
      setEvents(nextEvents)
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  useEffect(() => {
    void refresh()
    return window.nioma.worker.onChanged(() => void refresh())
  }, [])

  async function decide(request: WorkerProjectRequest, approve: boolean): Promise<void> {
    try {
      await window.nioma.worker.decideProjectRequest(request.id, approve)
      notify.success({ title: approve ? '已批准项目授权申请' : '已拒绝项目授权申请' })
      await refresh()
    } catch (cause) {
      notify.error({ title: '处理失败', description: formatIpcError(cause) })
    }
  }

  const pendingRequests = requests.filter((request) => request.status === 'pending')

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>交互、授权申请与审计</h2>
          <p className="muted">
            查看等待处理的审批/提问、控制端项目授权申请，以及敏感操作审计（不记录 Token 与密钥）。
          </p>
        </div>
        <Button variant="ghost" onClick={() => void refresh()}>
          刷新
        </Button>
      </header>
      {error ? <div className="alert error">{error}</div> : null}

      <div className="worker-subsection">
        <h3>待处理交互（{interactions.length}）</h3>
        {interactions.length === 0 ? (
          <p className="muted">当前没有等待处理的审批或提问。</p>
        ) : (
          <ul className="schedule-list">
            {interactions.map((item) => (
              <li key={item.interactionId} className="schedule-row">
                <div className="schedule-main">
                  <span className="schedule-title">
                    {item.kind === 'approval' ? '操作审批' : item.kind === 'plan' ? '方案确认' : 'Agent 提问'}
                    {item.taskId ? ` · 任务 ${item.taskId}` : ''}
                  </span>
                  <span className="muted schedule-meta">
                    {item.kind === 'approval'
                      ? `${String(item.payload.toolName ?? '')}：${String(item.payload.command ?? '').slice(0, 120)}`
                      : item.kind === 'plan'
                        ? String(item.payload.goal ?? '')
                        : `${Array.isArray(item.payload.questions) ? item.payload.questions.length : 0} 个问题`}
                    {item.expiresAt ? ` · 截止 ${formatAt(item.expiresAt)}` : ''}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="muted">外部控制端可通过 MCP 工具 list_pending_interactions 处理；本地弹层仍可同时处理。</p>
      </div>

      <div className="worker-subsection">
        <h3>项目授权申请（{pendingRequests.length}）</h3>
        {pendingRequests.length === 0 ? (
          <p className="muted">没有待处理的项目授权申请。</p>
        ) : (
          <ul className="schedule-list">
            {pendingRequests.map((request) => (
              <li key={request.id} className="schedule-row">
                <div className="schedule-main">
                  <span className="schedule-title">
                    {request.action === 'grant' ? '申请访问项目' : '申请撤销项目授权'} · {request.projectId}
                  </span>
                  <span className="muted schedule-meta">
                    客户端 {request.clientId} · {formatAt(request.createdAt)}
                    {request.reason ? ` · ${request.reason}` : ''}
                  </span>
                </div>
                <div className="schedule-actions">
                  <Button variant="primary" onClick={() => void decide(request, true)}>
                    批准
                  </Button>
                  <Button variant="danger" onClick={() => void decide(request, false)}>
                    拒绝
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="worker-subsection">
        <h3>操作审计</h3>
        <div className="worker-guide-bar">
          <Button
            variant="ghost"
            onClick={() => setExpanded((current) => (current === 'audit' ? null : 'audit'))}
          >
            {expanded === 'audit' ? '收起审计' : `查看审计（${audit.length}）`}
          </Button>
          <Button
            variant="ghost"
            onClick={() => setExpanded((current) => (current === 'events' ? null : 'events'))}
          >
            {expanded === 'events' ? '收起事件' : `查看事件（${events.length}）`}
          </Button>
        </div>
        {expanded === 'audit' ? (
          audit.length === 0 ? (
            <p className="muted">暂无审计记录。</p>
          ) : (
            <ol className="worker-access-log">
              {audit.map((entry) => (
                <li key={entry.id}>
                  <div className="worker-access-line">
                    <span className={`worker-status ${entry.result === 'ok' ? 'is-on' : 'is-error'}`}>
                      {entry.action}
                    </span>
                    <time>{formatAt(entry.at)}</time>
                  </div>
                  <div className="muted">
                    客户端 {entry.clientId ?? '-'} · {entry.result}
                    {entry.projectId ? ` · 项目 ${entry.projectId}` : ''}
                    {entry.target ? ` · ${entry.target}` : ''}
                    {entry.detail ? ` · ${entry.detail}` : ''}
                  </div>
                </li>
              ))}
            </ol>
          )
        ) : null}
        {expanded === 'events' ? (
          events.length === 0 ? (
            <p className="muted">暂无事件。</p>
          ) : (
            <ol className="worker-access-log">
              {events
                .slice(-50)
                .reverse()
                .map((event) => (
                  <li key={event.eventId}>
                    <div className="worker-access-line">
                      <span className="worker-status is-on">{event.type}</span>
                      <time>{formatAt(event.timestamp)}</time>
                    </div>
                    <div className="muted">
                      {event.taskId ? `任务 ${event.taskId} · ` : ''}
                      {event.runId ? `run ${event.runId} · ` : ''}
                      {JSON.stringify(event.payload).slice(0, 240)}
                    </div>
                  </li>
                ))}
            </ol>
          )
        ) : null}
      </div>
    </section>
  )
}
