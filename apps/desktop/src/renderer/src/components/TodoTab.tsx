import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { LibraryEntryKind, LibraryEntrySummary, LibraryScopeKind } from '@nioma/protocol'
import { sessionScopeOf } from '@nioma/protocol'
import {
  activeSessionIdAtom,
  modeAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import { nextLibraryRequestSeq, libraryInsertRequestAtom, libraryRunRequestAtom } from '../atoms/library-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { Button, Checkbox, Input, Select, confirm, notify } from '../ui'
import { LibraryEntryEditor } from './LibraryEntryEditor'

type Tab = 'tasks' | 'templates'
type TemplateFilter = 'all' | 'project' | 'global'

const RUN_LABELS: Record<string, string> = {
  starting: '启动中',
  running: '运行中',
  finished: '已结束',
  failed: '失败',
  cancelled: '已取消',
  unverified: '待核实',
}

interface EditingState {
  kind: LibraryEntryKind
  scope: LibraryScopeKind
  projectId?: string
  id: string
}

/**
 * 右侧「任务库」：待执行任务与提示词模板。
 *
 * - 待执行：项目范围的任务（含 Agent 工具写入的普通待办作为旧格式条目）；
 * - 提示词：全局模板 + 当前项目模板（Chat/通用会话只提供全局模板）。
 * 任务库只管保存与复用输入内容，执行情况仍在会话步骤面板与运行记录里。
 */
export function TodoTab(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const mode = useAtomValue(modeAtom)
  const setInsertRequest = useSetAtom(libraryInsertRequestAtom)
  const setRunRequest = useSetAtom(libraryRunRequestAtom)
  const setActiveSessionId = useSetAtom(activeSessionIdAtom)
  const setMode = useSetAtom(modeAtom)

  const session = useMemo(
    () => sessions.find((item) => item.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  )
  const scopeOfSession = session ? sessionScopeOf(session) : null
  const projectId =
    scopeOfSession === 'project' ? (session?.projectId ?? null) : null
  const canUseProject = mode === 'agent' && Boolean(projectId)

  const [tab, setTab] = useState<Tab>(canUseProject ? 'tasks' : 'templates')
  const [query, setQuery] = useState('')
  const [templateFilter, setTemplateFilter] = useState<TemplateFilter>('all')
  const [tasks, setTasks] = useState<LibraryEntrySummary[]>([])
  const [templates, setTemplates] = useState<LibraryEntrySummary[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<EditingState | null>(null)

  useEffect(() => {
    // 切到没有项目上下文的环境时，待执行页不可用，自动切回提示词。
    if (!canUseProject && tab === 'tasks') setTab('templates')
  }, [canUseProject, tab])

  const load = useCallback(async (): Promise<void> => {
    const trimmed = query.trim()
    const nextTasks = canUseProject
      ? await window.nioma.library.list({
          kind: 'task',
          scope: 'project',
          projectId: projectId ?? undefined,
          ...(trimmed ? { query: trimmed } : {}),
        })
      : []
    const global = await window.nioma.library.list({
      kind: 'template',
      scope: 'global',
      ...(trimmed ? { query: trimmed } : {}),
    })
    const project =
      canUseProject && templateFilter !== 'global'
        ? await window.nioma.library.list({
            kind: 'template',
            scope: 'project',
            projectId: projectId ?? undefined,
            ...(trimmed ? { query: trimmed } : {}),
          })
        : []
    setTasks(nextTasks)
    setTemplates(templateFilter === 'project' ? project : [...project, ...global])
  }, [canUseProject, projectId, query, templateFilter])

  useEffect(() => {
    let cancelled = false
    void load().catch((cause) => {
      if (!cancelled) setError(formatIpcError(cause))
    })
    return () => {
      cancelled = true
    }
  }, [load, activeSessionId, mode])

  useEffect(() => {
    const offLibrary = window.nioma.library.onChanged(() => {
      void load().catch(() => undefined)
    })
    const offTodos = window.nioma.session.todos.onChanged((notice) => {
      if (!activeSessionId || notice.sessionId === activeSessionId) {
        void load().catch(() => undefined)
      }
    })
    return () => {
      offLibrary()
      offTodos()
    }
  }, [load, activeSessionId])

  async function addPlain(): Promise<void> {
    const value = text.trim()
    if (!value || !activeSessionId || busy) return
    setBusy(true)
    setError('')
    try {
      await window.nioma.session.todos.add(activeSessionId, value)
      setText('')
      await load()
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(false)
    }
  }

  async function setDone(entry: LibraryEntrySummary, done: boolean): Promise<void> {
    if (!projectId) return
    try {
      await window.nioma.library.setDone({ projectId, id: entry.id, done })
      await load()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  async function togglePin(entry: LibraryEntrySummary): Promise<void> {
    try {
      await window.nioma.library.setPinned({
        kind: entry.kind,
        scope: entry.scope,
        ...(entry.scope === 'project' && (entry.projectId ?? projectId)
          ? { projectId: entry.projectId ?? projectId ?? undefined }
          : {}),
        id: entry.id,
        pinned: !entry.pinned,
      })
      await load()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  async function remove(entry: LibraryEntrySummary): Promise<void> {
    const ok = await confirm({
      title: entry.kind === 'task' ? '删除这条任务？' : '删除这条提示词？',
      content:
        entry.kind === 'task'
          ? '带详情的任务会移到回收站语义的软删除，库里不再显示；普通待办直接删除。'
          : '删除后无法从界面恢复，已插入到输入框的内容不受影响。',
      okText: '删除',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await window.nioma.library.remove({
        kind: entry.kind,
        scope: entry.scope,
        ...(entry.scope === 'project' && (entry.projectId ?? projectId)
          ? { projectId: entry.projectId ?? projectId ?? undefined }
          : {}),
        id: entry.id,
      })
      await load()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  function insert(entry: LibraryEntrySummary): void {
    setInsertRequest({
      seq: nextLibraryRequestSeq(),
      entryId: entry.id,
      kind: entry.kind,
      scope: entry.scope,
      ...(entry.scope === 'project' ? { projectId: entry.projectId ?? projectId ?? undefined } : {}),
    })
  }

  function runTask(entry: LibraryEntrySummary): void {
    if (!projectId) return
    const status = entry.run?.status
    if (status === 'starting' || status === 'running') {
      notify.info({ title: '这条任务正在启动或运行中' })
      return
    }
    setRunRequest({
      seq: nextLibraryRequestSeq(),
      taskId: entry.id,
      projectId,
      title: entry.title,
    })
  }

  async function saveAsTemplate(entry: LibraryEntrySummary): Promise<void> {
    if (!projectId) return
    try {
      await window.nioma.library.save({
        kind: 'template',
        scope: 'project',
        projectId,
        copyFromEntry: { kind: entry.kind, scope: entry.scope, projectId, id: entry.id },
      })
      notify.success({ title: '已另存为项目提示词' })
      setTab('templates')
      await load()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  if (!activeSessionId || !session) {
    return (
      <p className="muted file-hint">
        左侧选择或创建一个会话后，可以在这里维护当前项目的待执行任务与提示词。
      </p>
    )
  }

  const rows = tab === 'tasks' ? tasks : templates
  const openTasks = rows.filter((item) => !item.done)
  const doneTasks = rows.filter((item) => item.done)

  function renderEntry(entry: LibraryEntrySummary): React.JSX.Element {
    const run = entry.run
    const running = run?.status === 'starting' || run?.status === 'running'
    return (
      <li
        key={`${entry.kind}:${entry.scope}:${entry.id}`}
        className={`side-todo-item library-item${entry.done ? ' done' : ''}`}
      >
        <div className="library-item-head">
          {entry.kind === 'task' ? (
            <Checkbox
              checked={entry.done === true}
              onChange={(next) => void setDone(entry, next)}
              aria-label={entry.done ? `已完成：${entry.title}` : `未完成：${entry.title}`}
            >
              <span className="library-item-title">{entry.title}</span>
            </Checkbox>
          ) : (
            <span className="library-item-title">{entry.title}</span>
          )}
          <span className="library-item-badges">
            {entry.pinned ? <span className="library-badge">置顶</span> : null}
            {entry.kind === 'template' ? (
              <span className="library-badge">{entry.scope === 'global' ? '全局' : '项目'}</span>
            ) : null}
            {entry.legacy ? <span className="library-badge">纯文本</span> : null}
            {run ? (
              <span className={`library-badge library-run-${run.status}`}>
                {RUN_LABELS[run.status] ?? run.status}
              </span>
            ) : null}
          </span>
        </div>
        {entry.excerpt ? <p className="library-item-excerpt">{entry.excerpt}</p> : null}
        {run?.error ? <p className="library-item-error">{run.error}</p> : null}
        <div className="library-item-meta muted">
          {entry.attachmentCount > 0 ? `附件 ${entry.attachmentCount}` : null}
          {entry.attachmentCount > 0 && entry.refCount > 0 ? ' · ' : null}
          {entry.refCount > 0 ? `引用 ${entry.refCount}` : null}
        </div>
        <div className="library-item-actions">
          <Button variant="ghost" onClick={() => insert(entry)}>
            插入
          </Button>
          {entry.kind === 'task' ? (
            <Button
              variant="ghost"
              disabled={running || entry.legacy === true || run?.status === 'starting'}
              title={
                entry.legacy
                  ? '旧版纯文本待办没有详情内容，编辑标题/正文后可执行'
                  : running
                    ? '任务正在启动或运行中'
                    : undefined
              }
              onClick={() => runTask(entry)}
            >
              {run?.status === 'failed' ? '重试' : '新会话执行'}
            </Button>
          ) : null}
          {run?.sessionId ? (
            <Button
              variant="ghost"
              onClick={() => {
                if (!run.sessionId) return
                const target = sessions.find((item) => item.id === run.sessionId)
                if (target) setMode(target.mode)
                setActiveSessionId(run.sessionId)
              }}
            >
              查看会话
            </Button>
          ) : null}
          {!entry.legacy ? (
            <Button
              variant="ghost"
              onClick={() =>
                setEditing({
                  kind: entry.kind,
                  scope: entry.scope,
                  ...(entry.scope === 'project'
                    ? { projectId: entry.projectId ?? projectId ?? undefined }
                    : {}),
                  id: entry.id,
                })
              }
            >
              编辑
            </Button>
          ) : null}
          <Button variant="ghost" onClick={() => void togglePin(entry)}>
            {entry.pinned ? '取消置顶' : '置顶'}
          </Button>
          {entry.kind === 'task' && canUseProject ? (
            <Button variant="ghost" onClick={() => void saveAsTemplate(entry)}>
              存为提示词
            </Button>
          ) : null}
          <Button variant="ghost" onClick={() => void remove(entry)}>
            删除
          </Button>
        </div>
      </li>
    )
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}

      <div className="library-tabs" role="tablist" aria-label="任务库视图">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`library-tab${tab === 'tasks' ? ' is-active' : ''}`}
          disabled={!canUseProject}
          title={!canUseProject ? 'Chat 与通用助手不提供项目待执行任务' : undefined}
          onClick={() => setTab('tasks')}
        >
          待执行
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'templates'}
          className={`library-tab${tab === 'templates' ? ' is-active' : ''}`}
          onClick={() => setTab('templates')}
        >
          提示词
        </button>
      </div>

      <div className="library-filters">
        <Input
          aria-label="搜索任务库"
          size="sm"
          value={query}
          onChange={setQuery}
          placeholder="搜索标题、正文和附件名…"
        />
        {tab === 'templates' && canUseProject ? (
          <Select
            aria-label="提示词作用域"
            size="sm"
            value={templateFilter}
            onChange={(value) => setTemplateFilter(value as TemplateFilter)}
            options={[
              { value: 'all', label: '全部作用域' },
              { value: 'project', label: '仅当前项目' },
              { value: 'global', label: '仅全局' },
            ]}
          />
        ) : null}
      </div>

      {tab === 'tasks' && canUseProject ? (
        <form
          className="side-todo-form"
          onSubmit={(event) => {
            event.preventDefault()
            void addPlain()
          }}
        >
          <Input
            aria-label="待办内容"
            size="sm"
            value={text}
            onChange={setText}
            placeholder="快速添加一条待办…"
          />
          <button type="submit" className="primary" disabled={!text.trim() || busy}>
            添加
          </button>
        </form>
      ) : null}

      {tab === 'templates' && !canUseProject ? (
        <p className="muted file-hint">Chat 与通用助手只提供全局提示词；项目提示词在对应项目的 Agent 会话里可见。</p>
      ) : null}

      {rows.length === 0 ? (
        <p className="muted file-hint">
          {query.trim()
            ? '没有匹配的结果。'
            : tab === 'tasks'
              ? '当前项目还没有待执行任务。可以在输入框写好内容后点工具条的「//」→「暂存为任务」。'
              : '还没有提示词。写好一段需求后用工具条的「//」→「存为提示词」。'}
        </p>
      ) : tab === 'tasks' ? (
        <>
          <ul className="side-todo-list" aria-label="待执行任务">
            {openTasks.map(renderEntry)}
          </ul>
          {doneTasks.length > 0 ? (
            <details className="library-done">
              <summary>已完成（{doneTasks.length}）</summary>
              <ul className="side-todo-list" aria-label="已完成任务">
                {doneTasks.map(renderEntry)}
              </ul>
            </details>
          ) : null}
        </>
      ) : (
        <ul className="side-todo-list" aria-label="提示词列表">
          {rows.map(renderEntry)}
        </ul>
      )}

      <LibraryEntryEditor
        open={editing !== null}
        kind={editing?.kind ?? 'template'}
        scope={editing?.scope ?? 'global'}
        {...(editing?.projectId ? { projectId: editing.projectId } : {})}
        entryId={editing?.id ?? null}
        onClose={() => setEditing(null)}
        onSaved={() => void load().catch(() => undefined)}
      />
    </>
  )
}
