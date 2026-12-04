import { useEffect, useMemo, useState } from 'react'
import { useAtom, useAtomValue } from 'jotai'
import type { ChangedFile, FileNode, FilePreview, MemoryItem, TodoItem, TurnRecord } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, modeAtom } from '../atoms/session-atoms'
import { sidePanelCollapsedAtom, sidePanelTabAtom, type SidePanelTab } from '../atoms/ui-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

function formatClock(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/* ------------------------------------------------------------------ */
/* Tab: files (tree + preview + persistent reference files)            */
/* ------------------------------------------------------------------ */

function FilesTab(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeId) ?? null

  const [tree, setTree] = useState<FileNode[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<FilePreview | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const pinned = useMemo(() => new Set(project?.contextFiles ?? []), [project])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!project) {
      setTree([])
      setPreview(null)
      return
    }

    let cancelled = false
    setLoading(true)
    setPreview(null)

    void window.nioma.files
      .tree(project.id)
      .then((nodes) => {
        if (cancelled) return
        setTree(nodes)
        setLoading(false)
      })
      .catch((cause) => {
        if (cancelled) return
        setError(errorMessage(cause))
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [project])

  function toggle(path: string): void {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  async function openFile(path: string): Promise<void> {
    if (!project) return
    setError('')
    try {
      setPreview(await window.nioma.files.read(project.id, path))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function togglePin(path: string): Promise<void> {
    if (!project || busy) return
    const next = new Set(pinned)
    if (next.has(path)) next.delete(path)
    else next.add(path)

    setBusy(true)
    setError('')
    try {
      await window.nioma.projects.setContextFiles(project.id, [...next])
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  function renderNodes(nodes: FileNode[], depth: number): React.JSX.Element[] {
    return nodes.map((node) => {
      if (node.type === 'dir') {
        const open = expanded.has(node.path)
        return (
          <div key={node.path}>
            <button
              type="button"
              className="tree-row dir"
              style={{ paddingLeft: 8 + depth * 12 }}
              onClick={() => toggle(node.path)}
            >
              <span className="tree-caret">{open ? '▾' : '▸'}</span>
              {node.name}
              <span
                role="button"
                tabIndex={0}
                className={`tree-pin${pinned.has(node.path) ? ' on' : ''}`}
                aria-label={pinned.has(node.path) ? '取消常驻' : '设为常驻上下文'}
                title={pinned.has(node.path) ? '项目常驻上下文：设为目录，每轮注入其结构' : '设为项目常驻上下文'}
                onClick={(event) => {
                  event.stopPropagation()
                  void togglePin(node.path)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.stopPropagation()
                    void togglePin(node.path)
                  }
                }}
              >
                ★
              </span>
            </button>
            {open ? renderNodes(node.children ?? [], depth + 1) : null}
          </div>
        )
      }

      return (
        <button
          key={node.path}
          type="button"
          className={preview?.path === node.path ? 'tree-row file active' : 'tree-row file'}
          style={{ paddingLeft: 20 + depth * 12 }}
          onClick={() => void openFile(node.path)}
        >
          {node.name}
          <span
            role="button"
            tabIndex={0}
            className={`tree-pin${pinned.has(node.path) ? ' on' : ''}`}
            aria-label={pinned.has(node.path) ? '取消常驻' : '设为常驻上下文'}
            title={pinned.has(node.path) ? '项目常驻上下文：每轮注入该文件内容' : '设为项目常驻上下文'}
            onClick={(event) => {
              event.stopPropagation()
              void togglePin(node.path)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.stopPropagation()
                void togglePin(node.path)
              }
            }}
          >
            ★
          </span>
        </button>
      )
    })
  }

  return (
    <>
      {!project ? (
        <p className="muted file-hint">左侧选择一个项目。</p>
      ) : loading ? (
        <p className="muted file-hint">加载中…</p>
      ) : (
        <div className="file-tree">
          {tree.length === 0 ? <p className="muted file-hint">项目为空。</p> : renderNodes(tree, 0)}
        </div>
      )}

      {preview ? (
        <div className="file-preview">
          <div className="file-preview-header" title={preview.path}>
            {preview.path}
          </div>
          {preview.binary ? (
            <p className="muted file-hint">二进制文件，暂不预览。</p>
          ) : (
            <pre className="file-preview-body">{preview.content}</pre>
          )}
          {preview.truncated ? <p className="muted file-hint">内容过大，仅显示前 1MB。</p> : null}
        </div>
      ) : (
        <p className="muted file-hint side-hint">★ 标记的文件/目录会作为项目常驻上下文，每轮随提示注入。</p>
      )}

      {error ? <div className="alert error file-error">{error}</div> : null}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Tab: changes across all turns, with per-file revert                 */
/* ------------------------------------------------------------------ */

function ChangesTab(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const [turns, setTurns] = useState<TurnRecord[]>([])
  const [refreshAt, setRefreshAt] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    return subscribeAgentEvents((event) => {
      if (event.type === 'run.finished') setRefreshAt(Date.now())
    })
  }, [])

  useEffect(() => {
    if (!activeSessionId) {
      setTurns([])
      return
    }

    let cancelled = false
    void window.nioma.session
      .history(activeSessionId)
      .then((records) => {
        if (!cancelled) setTurns(records)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeSessionId, refreshAt])

  async function revert(turnId: string, path: string): Promise<void> {
    if (!activeSessionId || busy) return
    setBusy(path)
    setError('')
    try {
      await window.nioma.session.revert(activeSessionId, turnId, path)
      setRefreshAt(Date.now())
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  function renderChange(turn: TurnRecord, file: ChangedFile): React.JSX.Element {
    return (
      <li key={`${turn.id}:${file.path}`} className="change-item">
        <span className="change-path" title={file.path}>
          {file.path.split('/').slice(-2).join('/')}
        </span>
        <span className="change-add">+{file.added}</span>
        <span className="change-del">-{file.removed}</span>
        {file.reverted ? (
          <span className="change-reverted">已撤销</span>
        ) : (
          <button
            type="button"
            className="change-revert"
            disabled={busy !== null}
            onClick={() => void revert(turn.id, file.path)}
          >
            {busy === file.path ? '撤销中…' : '撤销'}
          </button>
        )}
      </li>
    )
  }

  if (!activeSessionId) {
    return (
      <p className="muted file-hint">左侧选择或创建一个会话。</p>
    )
  }

  const withChanges = turns.filter((turn) => turn.changes.length > 0)

  if (withChanges.length === 0) {
    return <p className="muted file-hint">还没有文件改动。Agent 修改文件后会出现在这里。</p>
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}
      <div className="tab-scroll">
        {withChanges
          .slice()
          .reverse()
          .map((turn, index) => {
            const number = withChanges.length - index
            return (
              <section key={turn.id} className="turn-changes">
                <header className="turn-changes-header">
                  <span className="turn-changes-title" title={turn.input}>
                    第 {number} 轮 · {formatClock(turn.finishedAt)}
                  </span>
                  <span className="muted">{turn.changes.length} 个文件</span>
                </header>
                <ul className="changes-list">
                  {turn.changes.map((file) => renderChange(turn, file))}
                </ul>
              </section>
            )
          })}
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Tab: project-scoped + global memory                                 */
/* ------------------------------------------------------------------ */

function MemoryTab(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const project = projects.find((item) => item.id === activeId) ?? null

  const [items, setItems] = useState<MemoryItem[]>([])
  const [text, setText] = useState('')
  const [scope, setScope] = useState<'project' | 'global'>(project ? 'project' : 'global')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setText('')
    setScope(project ? 'project' : 'global')
  }, [project])

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh(): Promise<void> {
    try {
      setItems(await window.nioma.memory.list())
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function submit(): Promise<void> {
    const value = text.trim()
    if (!value || busy) return

    setBusy(true)
    setError('')
    try {
      await window.nioma.memory.add({
        text: value,
        source: 'user',
        ...(scope === 'project' && project ? { projectId: project.id } : {}),
      })
      setText('')
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string): Promise<void> {
    try {
      await window.nioma.memory.remove(id)
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const projectItems = items.filter((item) => project && item.projectId === project.id)
  const globalItems = items.filter((item) => !item.projectId)

  function renderItem(item: MemoryItem): React.JSX.Element {
    return (
      <li key={item.id} className="memory-item">
        <div className="memory-main">
          <div className="memory-text">{item.text}</div>
          <div className="memory-meta">
            <span className="badge">{item.source === 'user' ? '用户指定' : '系统推断'}</span>
            <span>置信度 {item.confidence.toFixed(2)}</span>
          </div>
        </div>
        <div className="memory-actions">
          <button type="button" onClick={() => void remove(item.id)}>
            删除
          </button>
        </div>
      </li>
    )
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}

      <form
        className="side-memory-form"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <textarea
          aria-label="记忆内容"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={project ? `记到「${project.name}」或全局…` : '记一条全局记忆…'}
          rows={2}
        />
        <div className="memory-form-actions">
          <select
            aria-label="记忆范围"
            value={scope}
            onChange={(event) => setScope(event.target.value as 'project' | 'global')}
            disabled={!project}
          >
            <option value="project">本项目</option>
            <option value="global">全局</option>
          </select>
          <button type="submit" className="primary" disabled={!text.trim() || busy}>
            {busy ? '保存中…' : '添加'}
          </button>
        </div>
      </form>

      <div className="tab-scroll">
        {projectItems.length > 0 ? (
          <section className="memory-group">
            <header className="memory-group-header">{project?.name} · 本项目</header>
            <ul className="memory-list">{projectItems.map(renderItem)}</ul>
          </section>
        ) : null}

        <section className="memory-group">
          <header className="memory-group-header">全局记忆（所有会话可见）</header>
          {globalItems.length === 0 ? (
            <p className="muted file-hint">暂无全局记忆。</p>
          ) : (
            <ul className="memory-list">{globalItems.map(renderItem)}</ul>
          )}
        </section>
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Tab: session todos                                                  */
/* ------------------------------------------------------------------ */

function TodoTab(): React.JSX.Element {
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const [items, setItems] = useState<TodoItem[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!activeSessionId) {
      setItems([])
      return
    }

    let cancelled = false
    void window.nioma.session.todos
      .list(activeSessionId)
      .then((todos) => {
        if (!cancelled) setItems(todos)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeSessionId])

  async function add(): Promise<void> {
    const value = text.trim()
    if (!value || !activeSessionId || busy) return
    setBusy(true)
    setError('')
    try {
      await window.nioma.session.todos.add(activeSessionId, value)
      setText('')
      setItems(await window.nioma.session.todos.list(activeSessionId))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  async function toggle(id: string): Promise<void> {
    if (!activeSessionId) return
    try {
      await window.nioma.session.todos.toggle(activeSessionId, id)
      setItems(await window.nioma.session.todos.list(activeSessionId))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function remove(id: string): Promise<void> {
    if (!activeSessionId) return
    try {
      await window.nioma.session.todos.remove(activeSessionId, id)
      setItems(await window.nioma.session.todos.list(activeSessionId))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  if (!activeSessionId) {
    return <p className="muted file-hint">左侧选择或创建一个会话后，可以在这里维护本会话待办。</p>
  }

  return (
    <>
      {error ? <div className="alert error file-error">{error}</div> : null}

      <form
        className="side-todo-form"
        onSubmit={(event) => {
          event.preventDefault()
          void add()
        }}
      >
        <input
          aria-label="待办内容"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="添加待办…"
        />
        <button type="submit" className="primary" disabled={!text.trim() || busy}>
          添加
        </button>
      </form>

      {items.length === 0 ? (
        <p className="muted file-hint">本会话还没有待办。</p>
      ) : (
        <ul className="side-todo-list">
          {items.map((item) => (
            <li key={item.id} className={`side-todo-item${item.done ? ' done' : ''}`}>
              <label>
                <input
                  type="checkbox"
                  checked={item.done}
                  onChange={() => void toggle(item.id)}
                  aria-label={item.done ? `已完成：${item.text}` : `未完成：${item.text}`}
                />
                <span>{item.text}</span>
              </label>
              <button type="button" className="side-todo-remove" onClick={() => void remove(item.id)} aria-label={`删除待办：${item.text}`}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Panel shell: tabs + collapse                                        */
/* ------------------------------------------------------------------ */

const TABS: Array<{ id: SidePanelTab; label: string }> = [
  { id: 'files', label: '文件' },
  { id: 'changes', label: '改动' },
  { id: 'memory', label: '记忆' },
  { id: 'todos', label: '待办' },
]

export function SidePanel(): React.JSX.Element | null {
  const mode = useAtomValue(modeAtom)
  const [collapsed, setCollapsed] = useAtom(sidePanelCollapsedAtom)
  const [tab, setTab] = useAtom(sidePanelTabAtom)

  if (mode !== 'agent') return null

  if (collapsed) {
    return (
      <aside className="file-panel side-panel collapsed" aria-label="侧栏已收起">
        <button
          type="button"
          className="side-expand"
          aria-label="展开侧栏"
          title="展开侧栏（文件 / 改动 / 记忆 / 待办）"
          onClick={() => setCollapsed(false)}
        >
          ‹
        </button>
      </aside>
    )
  }

  return (
    <aside className="file-panel side-panel">
      <header className="side-panel-header">
        <div className="side-tabs" role="tablist" aria-label="侧栏面板">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              className={`side-tab${tab === entry.id ? ' active' : ''}`}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="side-collapse"
          aria-label="收起侧栏"
          title="收起侧栏"
          onClick={() => setCollapsed(true)}
        >
          ›
        </button>
      </header>

      <div className="side-panel-body" role="tabpanel">
        {tab === 'files' ? <FilesTab /> : null}
        {tab === 'changes' ? <ChangesTab /> : null}
        {tab === 'memory' ? <MemoryTab /> : null}
        {tab === 'todos' ? <TodoTab /> : null}
      </div>
    </aside>
  )
}
