import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  MIN_SCHEDULE_INTERVAL_MINUTES,
  sessionScopeOf,
  validateScheduleInput,
  type SessionInfo,
  type Schedule,
  type ScheduleInput,
  type ScheduleRunStatus,
} from '@nioma/protocol'
import { projectsAtom, activeProjectIdAtom } from '../atoms/project-atoms'
import { appViewAtom } from '../atoms/app-view-atoms'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { Button, Drawer, Icon, IconPicker, Input, Modal, Select, Textarea, confirm, notify } from '../ui'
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
      if (!session || (sessionScopeOf(session) === 'project' && !session.projectId)) {
        notify.error({ title: '无法打开会话', description: '关联会话或项目已不存在。' })
        return
      }
      setSessions(list)
      const general = sessionScopeOf(session) === 'general'
      setMode(general ? 'chat' : 'agent')
      if (!general) setActiveProject(session.projectId)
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
            仅在 Nioma 运行时触发。Chat 可独立运行，Agent 使用绑定项目的权限。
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
                <Icon name={schedule.icon} badge size={20} />
                <div className="schedule-main">
                  <span className="schedule-title">{schedule.title}</span>
                  <span className="muted schedule-meta">
                    {(() => {
                      if (schedule.mode === 'chat') return 'Chat · '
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
        description={historyTask && <span className="schedule-identity">
          <Icon name={historyTask.icon} badge size={16} />{historyTask.title}
        </span>}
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
  const [icon, setIcon] = useState(initial?.icon ?? 'clock')
  const [title, setTitle] = useState(initial?.title ?? '')
  const [mode, setMode] = useState(initial ? initial.mode ?? 'agent' : 'chat')
  const [projectId, setProjectId] = useState(initial?.projectId || projects[0]?.value || '')
  const [sessionId, setSessionId] = useState(initial?.sessionId ?? '')
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [output, setOutput] = useState(initial?.output ?? 'session')
  const [directory, setDirectory] = useState(initial?.directory ?? '')
  const [filename, setFilename] = useState(initial?.filename ?? '日报-{date}.md')
  const general = mode === 'chat'
  const candidates = sessions.filter(item =>
    item.mode === 'agent' && !item.workerTaskId && !item.flow && item.origin !== 'child' &&
    !item.childWriteScope && (!item.archived || item.id === sessionId) &&
    sessionScopeOf(item) === (general ? 'general' : 'project') &&
    item.projectId === (general ? '' : projectId))
  useEffect(() => {
    let cancelled = false
    void window.nioma.session.list().then(list => {
      if (!cancelled) setSessions(list)
    }).catch(cause => { if (!cancelled) setError(formatIpcError(cause)) })
    return () => { cancelled = true }
  }, [])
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
      icon,
      mode,
      projectId: general ? '' : projectId,
      sessionId,
      output,
      ...(output === 'directory' ? { directory } : {}),
      ...(output !== 'session' ? { filename: filename.trim() } : {}),
      prompt,
      kind,
      ...(kind === 'interval'
        ? { intervalMinutes: Number(intervalMinutes) || 0 }
        : { timeOfDay }),
    }
    try {
      const issue = validateScheduleInput(input)
      if (issue) throw new Error(issue)
      if (sessionId && !candidates.some(item => item.id === sessionId)) throw new Error('请重新选择目标会话')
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
        <div className="schedule-identity">
          <Icon name={icon} badge size={20} />
          <label>
            <span>标题</span>
            <Input value={title} onChange={setTitle} placeholder="例如：每天跑一遍测试" />
          </label>
        </div>
        <IconPicker label="任务图标" value={icon} onChange={setIcon} disabled={busy} />
        <label>
          <span>执行模式</span>
          <Select aria-label="执行模式" value={mode} options={[
            { value: 'chat', label: 'Chat 通用助手' }, { value: 'agent', label: 'Agent 项目助手' },
          ]} onChange={value => {
            setMode(value === 'chat' ? 'chat' : 'agent')
            setSessionId('')
          }} />
        </label>
        {!general && <label>
          <span>项目</span>
          <Select aria-label="项目" value={projectId} options={projects} placeholder="选择项目"
            onChange={value => { setProjectId(value); setSessionId('') }} />
        </label>}
        <label>
          <span>目标会话</span>
          <Select aria-label="目标会话" searchable value={sessionId || '__new'}
            options={[{ value: '__new', label: '首次运行时新建，之后复用' },
              ...candidates.map(item => ({ value: item.id, label: item.title }))]}
            onChange={value => setSessionId(value === '__new' ? '' : value)} />
        </label>
        {general && candidates.some(item => item.id === sessionId && item.tools === 'off') &&
          <p className="muted">此会话已关闭工具，无法联网搜索。请在会话里开启工具或更换会话。</p>}
        <label>
          <span>任务内容</span>
          <Textarea
            value={prompt}
            onChange={setPrompt}
            rows={4}
            placeholder={general ? '例如：搜索过去 24 小时的科技新闻，整理中文摘要并附来源链接' : '例如：运行 bun run test，失败时说明原因'}
          />
        </label>
        <label>
          <span>保存位置</span>
          <Select aria-label="保存位置" value={output} onChange={value =>
            setOutput(value === 'workspace' || value === 'directory' ? value : 'session')}
            options={[
              { value: 'session', label: '仅保留在会话中' },
              { value: 'workspace', label: general ? '会话和会话工作目录' : '会话和项目根目录' },
              { value: 'directory', label: '会话和指定目录' },
            ]} />
        </label>
        {output === 'directory' && <div>
          <Button disabled={busy} onClick={async () => {
            try {
              const path = await window.nioma.schedule.pickDirectory()
              if (path) setDirectory(path)
            } catch (cause) { setError(formatIpcError(cause)) }
          }}>{directory ? '更换目录' : '选择目录'}</Button>
          <p className="muted">{directory || '仅用于保存回复，不向模型开放该目录。'}</p>
        </div>}
        {output !== 'session' && <label>
          <span>文件名</span>
          <Input value={filename} onChange={setFilename} placeholder="新闻日报-{date}.md" />
          <span className="muted">成功后保存最终回复。{'{date}'} 使用本地日期，同名文件自动加序号。</span>
        </label>}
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
        <p className="muted">{sessionId ? '每次任务都会向所选会话追加一轮对话。' :
          '首次运行会新建「⏱ 标题」会话，之后复用。原会话和历史记录会保留。'}</p>
      </div>
    </Modal>
  )
}
