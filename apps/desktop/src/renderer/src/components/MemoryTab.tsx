import { useEffect, useState } from 'react'
import { useAtomValue } from 'jotai'
import type { MemoryItem } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { Input, Select, Textarea } from '../ui'

/**
 * 记忆 Tab：条目式长期记忆，项目/全局两种范围。
 *
 * 与改动、待办 Tab 同一判据：自带状态、不与其他 Tab 共享变量。
 */
export function MemoryTab(): React.JSX.Element {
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
        <Textarea
          aria-label="记忆内容"
          size="sm"
          value={text}
          onChange={setText}
          placeholder={project ? `记到「${project.name}」或全局…` : '记一条全局记忆…'}
          rows={2}
        />
        <div className="memory-form-actions">
          <Select
            aria-label="记忆范围"
            value={scope}
            onChange={(value) => setScope(value as 'project' | 'global')}
            disabled={!project}
            options={[
              { value: 'project', label: '本项目' },
              { value: 'global', label: '全局' },
            ]}
          />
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

