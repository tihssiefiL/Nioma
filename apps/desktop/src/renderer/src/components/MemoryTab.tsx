import { useEffect, useState } from 'react'
import { useAtomValue } from 'jotai'
import type { MemoryItem } from '@nioma/protocol'
import { projectsAtom } from '../atoms/project-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { Button, Select, Textarea } from '../ui'

type Scope = 'session' | 'project' | 'global'

export function MemoryTab({ sessionId, projectId }: {
  sessionId: string | null
  projectId: string | null
}): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const project = projects.find((item) => item.id === projectId) ?? null
  const options = [
    ...(sessionId ? [{ value: 'session', label: '本会话' }] : []),
    ...(project ? [{ value: 'project', label: '本项目' }] : []),
    { value: 'global', label: '全局' },
  ]

  const [items, setItems] = useState<MemoryItem[]>([])
  const [text, setText] = useState('')
  const [scope, setScope] = useState<Scope>(project ? 'project' : sessionId ? 'session' : 'global')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    void refresh()
    return window.nioma.memory.onChanged(() => void refresh())
  }, [sessionId])

  async function refresh(): Promise<void> {
    try {
      setItems(await window.nioma.memory.list(sessionId ?? undefined))
    } catch (cause) {
      setError(formatIpcError(cause))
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
        ...(scope === 'session' && sessionId ? { sessionId } : {}),
        ...(scope === 'project' && project ? { projectId: project.id } : {}),
      })
      setText('')
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string): Promise<void> {
    try {
      await window.nioma.memory.remove(id)
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  const sessionItems = items.filter((item) => sessionId && item.sessionId === sessionId)
  const projectItems = items.filter((item) => project && item.projectId === project.id)
  const globalItems = items.filter((item) => !item.projectId && !item.sessionId)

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
          <Button type="button" onClick={() => void remove(item.id)}>
            删除
          </Button>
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
        <Textarea
          aria-label="记忆内容"
          size="sm"
          value={text}
          onChange={setText}
          placeholder={scope === 'session' ? '仅在当前会话中使用…' : scope === 'project' ? `记到「${project?.name}」…` : '记一条全局记忆…'}
          rows={2}
        />
        <div className="memory-form-actions">
          <Select
            aria-label="记忆范围"
            value={scope}
            onChange={(value) => setScope(value as Scope)}
            disabled={options.length === 1}
            options={options}
          />
          <Button type="submit" variant="primary" disabled={!text.trim() || busy}>
            {busy ? '保存中…' : '添加'}
          </Button>
        </div>
      </form>

      <div className="tab-scroll">
        {sessionId && (
          <section className="memory-group">
            <header className="memory-group-header">本会话记忆</header>
            {sessionItems.length ? (
              <ul className="memory-list">{sessionItems.map(renderItem)}</ul>
            ) : (
              <p className="muted file-hint">仅当前会话可见，删除会话时一并清除。</p>
            )}
          </section>
        )}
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

