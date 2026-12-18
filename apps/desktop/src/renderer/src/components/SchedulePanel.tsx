import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  MIN_SCHEDULE_INTERVAL_MINUTES,
  type Schedule,
  type ScheduleInput,
  type ScheduleRunStatus,
} from '@nioma/protocol'
import { projectsAtom, activeProjectIdAtom } from '../atoms/project-atoms'
import { appViewAtom } from '../atoms/app-view-atoms'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { Button, Drawer, Input, Modal, Select, Textarea, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

const STATUS_LABEL: Record<ScheduleRunStatus, string> = {
  running: '运行中',
  done: '完成',
  failed: '失败',
  skipped: '已跳过',
}

function formatAt(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false }).slice(5)
}

/**
 * 定时任务面板。
 *
 * 只做三件可控的事：列出现在有什么、改排期或暂停、立刻跑一次看结果。没有
 * “补跑历史”“批量创建”，因为这两件事最容易把自动化变成不可预期的副作用。
 */
export function SchedulePanel(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const setMode = useSetAtom(modeAtom)
  const setActiveProject = useSetAtom(activeProjectIdAtom)
  const setActiveSession = useSetAtom(activeSessionIdAtom)
  const [items, setItems] = useState<Schedule[]>([])

  const setView = useSetAtom(appViewAtom)
  const setSessions = useSetAtom(sessionsAtom)
  const [opening, setOpening] = useState(false)

  async function openSession(sessionId: string): Promise<void> {
    setOpening(true)
    try {
      // 设置页打开时侧栏已卸载，刚触发的任务会话可能还不在本地列表中。
      const list = await window.nioma.session.list()
      const session = list.find(item => item.id === sessionId)
      if (!session?.projectId) {
        notify.error({ title: '无法打开会话', description: '关联会话或项目已不存在。' })
        return
      }
      setSessions(list)
      setMode('agent')
      setActiveProject(session.projectId)
      setActiveSession(session.id)
      setHistoryId(null)
      setView('chat')
    } catch (cause) {
      notify.error({ title: '无法打开会话', description: formatIpcError(cause) })
    } finally {
      setOpening(false)
    }
  }
  // 首次读取完成前不画空态：避免「还没有定时任务」闪一下再跳成列表。
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [editing, setEditing] = useState<Schedule | null>(null)
  const [creating, setCreating] = useState(false)
  const [historyId, setHistoryId] = useState<string | null>(null)
  const historyTask = items.find(item => item.id === historyId)

  async function refresh(): Promise<void> {
    try {
      setItems(await window.nioma.schedule.list())
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    return window.nioma.schedule.onChanged(() => void refresh())
  }, [])

  async function toggle(schedule: Schedule): Promise<void> {
    setBusyId(schedule.id)
    try {
      await window.nioma.schedule.update(schedule.id, { enabled: !schedule.enabled })
      await refresh()
    } catch (cause) {
      notify.error({ title: '更新失败', description: formatIpcError(cause) })
    } finally {
      setBusyId(null)
    }
  }

  async function runNow(schedule: Schedule): Promise<void> {
    setBusyId(schedule.id)
    try {
      const result = await window.nioma.schedule.runNow(schedule.id)
      await refresh()
      if (result.status === 'started') {
        notify.success({
          title: '已触发一次',
          description: '结果会出现在它自己的会话里。',
          action: {
            label: '查看会话',
            onClick: () => void openSession(result.sessionId),
          },
        })
      } else if (result.status === 'skipped') {
        notify.info({ title: '本次已跳过', description: result.note })
      } else {
        notify.error({ title: '触发失败', description: result.note })
      }
    } catch (cause) {
      notify.error({ title: '触发失败', description: formatIpcError(cause) })
    } finally {
      setBusyId(null)
    }
  }

  async function remove(schedule: Schedule): Promise<void> {
    const ok = await confirm({
      title: '删除定时任务',
      content: `「${schedule.title}」将被删除，已产生的会话与历史记录保留。`,
      okText: '删除',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await window.nioma.schedule.remove(schedule.id)
      await refresh()
    } catch (cause) {
      notify.error({ title: '删除失败', description: formatIpcError(cause) })
    }
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>定时任务</h2>
          <p className="muted">
            只在 Nioma 运行时触发；触发的是普通 Agent 轮次，文件授权与手动发消息一致，不额外扩权。
            会话正在运行时本次跳过，不排队补跑。
          </p>
        </div>
        <button type="button" className="primary" onClick={() => setCreating(true)}>
          新建任务
        </button>
      </header>

      {error ? <div className="alert error">{error}</div> : null}
      {loading ? (
        <p className="muted">正在读取定时任务…</p>
      ) : items.length === 0 ? (
        <p className="muted">还没有定时任务。适合放“每天跑一遍测试”“每周整理一次变更”这类例行工作。</p>
      ) : (
        <ul className="schedule-list">
          {items.map((schedule) => {
            const latest = schedule.history[0]
            return (
              <li key={schedule.id} className={`schedule-row${schedule.enabled ? '' : ' paused'}`}>
                <div className="schedule-main">
                  <span className="schedule-title">{schedule.title}</span>
                  <span className="muted schedule-meta">
                    {(() => {
                      const project = projects.find((item) => item.id === schedule.projectId)
                      return project ? `项目：${project.name} · ` : '项目已缺失 · '
                    })()}
                    {schedule.kind === 'daily'
                      ? `每天 ${schedule.timeOfDay}`
                      : `每 ${schedule.intervalMinutes} 分钟`}
                    {schedule.enabled
                      ? ` · 下次 ${formatAt(schedule.nextRunAt)}`
                      : ' · 已暂停'}
                    {latest ? ` · 上次${STATUS_LABEL[latest.status]}` : ''}
                    {latest?.note ? `（${latest.note}）` : ''}
                  </span>
                </div>
                <div className="schedule-actions">
                  {schedule.history.length > 0 ? (
                    <Button variant="ghost" aria-haspopup="dialog" onClick={() => setHistoryId(schedule.id)}>
                      执行记录 {schedule.history.length}
                    </Button>
                  ) : null}
                  <button
                    type="button"
                    className="ghost"
                    disabled={busyId === schedule.id}
                    onClick={() => void runNow(schedule)}
                  >
                    立即运行
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={busyId === schedule.id}
                    onClick={() => void toggle(schedule)}
                  >
                    {schedule.enabled ? '暂停' : '启用'}
                  </button>
                  <button type="button" className="ghost" onClick={() => setEditing(schedule)}>
                    编辑
                  </button>
                  <button type="button" className="ghost danger-text" onClick={() => void remove(schedule)}>
                    删除
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <Drawer
        open={!!historyTask}
        onClose={() => setHistoryId(null)}
        title="执行记录"
        description={historyTask?.title}
        size="min(460px, 100vw)"
      >
        <ol className="schedule-runs">
          {historyTask?.history.map((run, index) => {
            const sessionId = run.sessionId
            return (
              <li key={run.runId ?? run.startedAt + '-' + index}>
                <div className="schedule-run-heading">
                  <strong className={run.status}>{STATUS_LABEL[run.status]}</strong>
                  <time dateTime={new Date(run.startedAt).toISOString()}>
                    {new Date(run.startedAt).toLocaleString('zh-CN', { hour12: false })}
                  </time>
                  {sessionId && (
                    <Button variant="ghost" disabled={opening} onClick={() => void openSession(sessionId)}>
                      查看会话
                    </Button>
                  )}
                </div>
                {run.note && <p>{run.note}</p>}
              </li>
            )
          })}
        </ol>
      </Drawer>

      {creating || editing ? (
        <ScheduleForm
          projects={projects.map((project) => ({ value: project.id, label: project.name }))}
          initial={editing}
          onClose={() => {
            setCreating(false)
            setEditing(null)
          }}
          onSaved={() => {
            setCreating(false)
            setEditing(null)
            void refresh()
          }}
        />
      ) : null}
    </section>
  )
}

function ScheduleForm({
  projects,
  initial,
  onClose,
  onSaved,
}: {
  projects: Array<{ value: string; label: string }>
  initial: Schedule | null
  onClose: () => void
  onSaved: () => void
}): React.JSX.Element {
  const [title, setTitle] = useState(initial?.title ?? '')
  const [projectId, setProjectId] = useState(initial?.projectId ?? projects[0]?.value ?? '')
  const [prompt, setPrompt] = useState(initial?.prompt ?? '')
  const [kind, setKind] = useState<'interval' | 'daily'>(initial?.kind ?? 'interval')
  const [intervalMinutes, setIntervalMinutes] = useState(String(initial?.intervalMinutes ?? 60))
  const [timeOfDay, setTimeOfDay] = useState(initial?.timeOfDay ?? '09:00')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save(): Promise<void> {
    if (busy) return
    setBusy(true)
    setError('')
    const input: ScheduleInput = {
      title,
      projectId,
      prompt,
      kind,
      ...(kind === 'interval'
        ? { intervalMinutes: Number(intervalMinutes) || 0 }
        : { timeOfDay }),
    }
    try {
      if (initial) await window.nioma.schedule.update(initial.id, input)
      else await window.nioma.schedule.create(input)
      onSaved()
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={initial ? '编辑定时任务' : '新建定时任务'}
      size="md"
      footer={
        <>
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="primary" onClick={() => void save()} disabled={busy}>
            保存
          </button>
        </>
      }
    >
      <div className="schedule-form">
        <label>
          <span>标题</span>
          <Input value={title} onChange={setTitle} placeholder="例如：每天跑一遍测试" />
        </label>
        <label>
          <span>项目</span>
          <Select
            value={projectId}
            onChange={(value) => setProjectId(typeof value === 'string' ? value : '')}
            options={projects}
            placeholder="选择项目"
          />
        </label>
        <label>
          <span>任务内容</span>
          <Textarea
            value={prompt}
            onChange={setPrompt}
            rows={4}
            placeholder="交给 Agent 的一句话任务，例如：跑 bun run test，失败时说明原因"
          />
        </label>
        <label>
          <span>触发方式</span>
          <Select
            value={kind}
            onChange={(value) => setKind(value === 'daily' ? 'daily' : 'interval')}
            options={[
              { value: 'interval', label: '按间隔' },
              { value: 'daily', label: '每天定时' },
            ]}
          />
        </label>
        {kind === 'interval' ? (
          <label>
            <span>间隔（分钟，至少 {MIN_SCHEDULE_INTERVAL_MINUTES}）</span>
            <Input value={intervalMinutes} onChange={setIntervalMinutes} inputMode="numeric" />
          </label>
        ) : (
          <label>
            <span>时间（HH:MM，本地时区）</span>
            <Input value={timeOfDay} onChange={setTimeOfDay} placeholder="09:00" />
          </label>
        )}
        {error ? <div className="alert error">{error}</div> : null}
        {initial && projectId !== initial.projectId ? (
          <p className="muted">
            换项目后，下一次触发会在新项目里新建会话；原会话与历史记录仍保留在旧项目。
          </p>
        ) : initial ? null : (
          <p className="muted">
            保存后立即生效。第一次触发会自动建立一条「⏱ 标题」的会话，之后复用同一段对话。
          </p>
        )}
      </div>
    </Modal>
  )
}
