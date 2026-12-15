import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  WORKER_TASK_STATUS_LABELS,
  type WorkerTask,
  type WorkerTaskStatus,
} from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, modeAtom } from '../atoms/session-atoms'
import { confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

function formatAt(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false }).slice(5)
}

const STATUS_CLASS: Record<WorkerTaskStatus, string> = {
  queued: 'paused',
  running: '',
  waiting_approval: 'needs-attention',
  completed: '',
  failed: 'paused',
  cancelled: 'paused',
  timeout: 'paused',
  interrupted: 'paused',
}

function isTerminal(status: WorkerTaskStatus): boolean {
  return status !== 'queued' && status !== 'running' && status !== 'waiting_approval'
}

/**
 * 外部接管任务列表：查看外部下发任务的状态与结果，可取消、重试或跳到对应会话。
 * 设置页「外部接管」内嵌使用，也可独立挂载。
 */
export function WorkerTasksPanel(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const setMode = useSetAtom(modeAtom)
  const setActiveProject = useSetAtom(activeProjectIdAtom)
  const setActiveSession = useSetAtom(activeSessionIdAtom)
  const [tasks, setTasks] = useState<WorkerTask[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  async function refresh(): Promise<void> {
    try {
      setTasks(await window.nioma.worker.listTasks())
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    return window.nioma.worker.onChanged(() => void refresh())
  }, [])

  function openSession(task: WorkerTask): void {
    if (!task.sessionId) return
    setMode('agent')
    if (task.projectId) setActiveProject(task.projectId)
    setActiveSession(task.sessionId)
  }

  async function cancel(task: WorkerTask): Promise<void> {
    const ok = await confirm({
      title: '取消外部任务',
      content: `「${task.input.title}」将被取消，已执行的操作不会回滚。`,
      okText: '取消任务',
      cancelText: '继续执行',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(task.id)
    try {
      await window.nioma.worker.cancelTask(task.id)
      await refresh()
    } catch (cause) {
      notify.error({ title: '取消失败', description: formatIpcError(cause) })
    } finally {
      setBusyId(null)
    }
  }

  async function retry(task: WorkerTask): Promise<void> {
    setBusyId(task.id)
    try {
      await window.nioma.worker.retryTask(task.id)
      await refresh()
    } catch (cause) {
      notify.error({ title: '重试失败', description: formatIpcError(cause) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>接管记录</h2>
          <p className="muted">
            外部 Agent 下发的任务都在这里。进入对应会话可以像普通对话一样查看过程、审批高风险操作。
          </p>
        </div>
        <button type="button" className="ghost" onClick={() => void refresh()}>
          刷新
        </button>
      </header>

      {error ? <div className="alert error">{error}</div> : null}
      {loading ? (
        <p className="muted">正在读取外部任务…</p>
      ) : tasks.length === 0 ? (
        <p className="muted">还没有外部任务。在外部控制端（如 Codex）里配置好接入后，它下发的任务会出现在这里。</p>
      ) : (
        <ul className="schedule-list">
          {tasks.map((task) => {
            const project = projects.find((item) => item.id === task.projectId)
            const expired = isTerminal(task.status)
            const awaiting = task.awaitingApproval
            return (
              <li
                key={task.id}
                className={`schedule-row${STATUS_CLASS[task.status] ? ` ${STATUS_CLASS[task.status]}` : ''}`}
              >
                <div className="schedule-main">
                  <span className="schedule-title">{task.input.title}</span>
                  <span className="muted schedule-meta">
                    {project ? `项目：${project.name} · ` : '项目已缺失 · '}
                    第 {task.attempt} 次尝试 · {task.input.mode === 'readonly' ? '只读' : '写任务'} ·{' '}
                    {WORKER_TASK_STATUS_LABELS[task.status]}
                    {task.createdAt ? ` · ${formatAt(task.createdAt)}` : ''}
                    {awaiting
                      ? ` · 等待审批${awaiting.tool ? `（${awaiting.tool}${awaiting.ruleTitle ? `：${awaiting.ruleTitle}` : ''}）` : ''}`
                      : ''}
                    {task.error ? ` · ${task.error}` : ''}
                  </span>
                </div>
                <div className="schedule-actions">
                  {task.result && task.result.changedFiles.length > 0 ? (
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => setExpandedId((current) => (current === task.id ? null : task.id))}
                    >
                      {expandedId === task.id ? '收起结果' : `变更 ${task.result.changedFiles.length}`}
                    </button>
                  ) : null}
                  {task.sessionId ? (
                    <button type="button" className="ghost" onClick={() => openSession(task)}>
                      查看会话
                    </button>
                  ) : null}
                  {expired ? (
                    <button
                      type="button"
                      className="ghost"
                      disabled={busyId === task.id}
                      onClick={() => void retry(task)}
                    >
                      重试
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ghost danger-text"
                      disabled={busyId === task.id}
                      onClick={() => void cancel(task)}
                    >
                      取消
                    </button>
                  )}
                </div>
                {expandedId === task.id && task.result ? (
                  <div className="worker-task-result">
                    {task.result.summary ? <p className="worker-task-summary">{task.result.summary}</p> : null}
                    <p className="muted">
                      改动文件：{task.result.changedFiles.join('、')} · 耗时 {task.result.durationSeconds} 秒
                    </p>
                    {task.result.verification.length > 0 ? (
                      <ul className="schedule-history">
                        {task.result.verification.map((check) => (
                          <li key={check.name} className="schedule-history-item">
                            <span className={`schedule-run-status ${check.status === 'passed' ? 'done' : check.status === 'failed' ? 'failed' : 'skipped'}`}>
                              {check.status === 'passed' ? '通过' : check.status === 'failed' ? '失败' : '未知'}
                            </span>
                            <span>{check.name}</span>
                            {check.detail ? <span className="muted">{check.detail}</span> : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
