import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { inTaskCenterScope, type ProjectJob, type SessionInfo, type TaskCenterScope } from '@nioma/protocol'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { sessionIndicatorAtom } from '../atoms/session-status-atoms'
import { pendingInteractionsAtom } from '../atoms/interaction-atoms'
import { turnQueuesAtom } from '../atoms/turn-queues'
import { interactionSessionId, type SessionIndicatorStatus } from '../lib/session-status'
import { formatRelativeTime } from '../lib/relative-time'
import { formatIpcError } from '../lib/ipc-error'
import { Button, Drawer, confirm, notify } from '../ui'

const labels = {
  blocked: '待处理', running: '执行中', failed: '失败或中断',
  queued: '有待发消息', completed: '已完成', cancelled: '已取消',
}
type Status = keyof typeof labels
interface Row {
  key: string
  sessionId: string
  title: string
  detail: string
  at: number
  status: Status
  job?: ProjectJob
}

export function TaskCenter({ projectId, name, sessions }: {
  projectId: TaskCenterScope
  name: string
  sessions: SessionInfo[]
}) {
  // null 是 Chat，undefined 表示抽屉关闭。
  const [openScope, setOpenScope] = useState<TaskCenterScope>()
  const open = openScope === projectId
  if (openScope !== undefined && !open) setOpenScope(undefined)
  const indicators = useAtomValue(sessionIndicatorAtom)
  const queues = useAtomValue(turnQueuesAtom)
  const [filter, setFilter] = useState<Status | 'all'>('all')
  const pending = useAtomValue(pendingInteractionsAtom)
  const setActive = useSetAtom(activeSessionIdAtom)
  const [jobs, setJobs] = useState<ProjectJob[]>([])
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)
  const [stopping, setStopping] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let disposed = false
    let timer: number | undefined
    async function load() {
      try {
        const list = await window.nioma.agent.jobs(projectId)
        if (disposed) return
        setJobs(list)
        setError('')
      } catch (cause) {
        if (!disposed) setError(formatIpcError(cause))
      } finally {
        if (!disposed) timer = window.setTimeout(load, 3000)
      }
    }
    void load()
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [open, projectId, revision])

  async function stop(job: ProjectJob) {
    if (!await confirm({ title: '停止后台作业', content: job.command, okText: '停止', tone: 'danger' })) return
    setStopping(job.id)
    try {
      await window.nioma.agent.cancelJob(projectId, job.sessionId, job.id)
      refresh(n => n + 1)
    } catch (cause) {
      notify.error({ title: '停止失败', description: formatIpcError(cause) })
    } finally {
      setStopping(null)
    }
  }

  const scoped = sessions.filter(s => inTaskCenterScope(s, projectId))
  const sessionStatus = (session: SessionInfo): SessionIndicatorStatus | 'queued' | null =>
    indicators.get(session.id) ?? (session.status === 'running' ? 'running' : queues[session.id] ? 'queued' : null)
  const attention = scoped.filter(s => sessionStatus(s) === 'blocked').length
  const running = scoped.filter(s => sessionStatus(s) === 'running').length
  const badge = (count: number) => count > 99 ? '99+' : count
  const summary = [
    attention > 0 ? `${attention} 待处理` : '',
    running > 0 ? `${running} 进行中` : '',
  ].filter(Boolean).join('，')
  const entry = <Button variant="ghost" className="task-center-entry"
    aria-label={summary ? `任务中心，${summary}` : '任务中心'}
    aria-haspopup="dialog" onClick={() => {
    setFilter('all')
    setJobs([])
    setError('')
    setOpenScope(projectId)
  }}>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 4h6.5M8 11h6.5" />
      <path className="task-check" pathLength="1" d="m1.5 4 1.5 1.5 3-3" />
      <path className="task-check" pathLength="1" d="M1.5 11l1.5 1.5 3-3" />
    </svg>
    任务中心
    {attention > 0 && <span>{badge(attention)}</span>}
    {running > 0 && <span className="task-center-running">{badge(running)}</span>}
  </Button>
  if (!open) return entry

  const rows: Row[] = []
  for (const session of scoped) {
    const { id, title, updatedAt } = session
    const queue = queues[id]
    const status = sessionStatus(session)
    if (!status) continue
    const request = pending.find(item => interactionSessionId(item) === id)
    const details = [session.origin === 'child' ? '子会话' : '会话']
    if (status === 'blocked') details.push(request?.kind === 'approval' ? '等待授权'
      : request?.kind === 'plan' ? '等待方案审批' : request ? '等待回答' : '等待确认或验收')
    if (status === 'completed') details.push('未读')
    if (queue) details.push(queue.items.length + (queue.paused ? ' 条已暂停' : ' 条待发'))
    rows.push({ key: 'session-' + id, sessionId: id, title, detail: details.join(' · '), at: updatedAt, status })
  }
  const titles = new Map(scoped.map(s => [s.id, s.title]))
  for (const job of jobs) {
    if (!titles.has(job.sessionId)) continue
    rows.push({
      key: 'job-' + job.id, sessionId: job.sessionId, job,
      title: job.command, detail: '后台作业 · ' + titles.get(job.sessionId),
      at: job.finishedAt ?? job.startedAt,
      status: job.status === 'done' ? 'completed' : job.status,
    })
  }
  const order = Object.keys(labels) as Status[]
  rows.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.at - a.at)
  // 有待发消息的会话也可能正在执行或刚刚失败。筛选时保留两个维度，总数只计一次。
  const matches = (row: Row, key: Status) =>
    row.status === key || (key === 'queued' && !row.job && !!queues[row.sessionId])
  const visible = filter === 'all' ? rows : rows.filter(row => matches(row, filter))
  return <>
    {entry}
    <Drawer open onClose={() => setOpenScope(undefined)} title={`任务中心 · ${name}`} size={500}
      description="会话状态、待发消息和本次运行的后台作业">
      <div className="task-center-tabs" role="group" aria-label="按任务状态筛选">
        {(['all', ...order] as const).map(key => {
          const count = key === 'all' ? rows.length : rows.filter(row => matches(row, key)).length
          if (!count && key !== 'all' && key !== filter) return null
          return <Button key={key} aria-pressed={key === filter} variant={key === filter ? 'primary' : 'ghost'}
            onClick={() => setFilter(key)}>{key === 'all' ? '全部' : labels[key]} {count}</Button>
        })}
      </div>
      {error && <p role="alert">后台作业刷新失败，列表可能过期。{error}</p>}
      {!visible.length && <p className="muted">当前没有符合条件的任务。</p>}
      {visible.map(row => <div className="task-center-row" key={row.key}>
        <div className="task-center-meta">
          <span data-status={row.status}>{labels[row.status]}</span>
          <span>{row.detail}</span>
          <time title={new Date(row.at).toLocaleString()}>{formatRelativeTime(row.at)}</time>
        </div>
        <strong>{row.title || '未命名会话'}</strong>
        <div className="task-center-actions">
          {row.job?.status === 'running' && <Button variant="danger" disabled={!!stopping || !!error}
            onClick={() => void stop(row.job!)}>停止作业</Button>}
          <Button onClick={() => { setActive(row.sessionId); setOpenScope(undefined) }}>
            {row.status === 'blocked' ? '去处理' : '打开会话'}
          </Button>
        </div>
      </div>)}
    </Drawer>
  </>
}
