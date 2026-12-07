import { useEffect, useState } from 'react'
import { useAtomValue } from 'jotai'
import type { TodoItem } from '@nioma/protocol'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { Checkbox, Input } from '../ui'

/**
 * 待办 Tab：项目级清单，Agent 工具写的是同一份，主进程推送后重新拉取。
 *
 * 与改动 Tab 一样自带状态、不与其他 Tab 共享变量，搬出来是纯移位。
 */
export function TodoTab(): React.JSX.Element {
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
    const load = (): void => {
      void window.nioma.session.todos
        .list(activeSessionId)
        .then((todos) => {
          if (!cancelled) setItems(todos)
        })
        .catch(() => {})
    }
    load()
    // 待办属于项目，Agent 工具也会写入同一份清单：主进程推送后重新拉取。
    const off = window.nioma.session.todos.onChanged((notice) => {
      if (notice.sessionId === activeSessionId) load()
    })
    return () => {
      cancelled = true
      off()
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
      setError(formatIpcError(cause))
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
      setError(formatIpcError(cause))
    }
  }

  async function remove(id: string): Promise<void> {
    if (!activeSessionId) return
    try {
      await window.nioma.session.todos.remove(activeSessionId, id)
      setItems(await window.nioma.session.todos.list(activeSessionId))
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  if (!activeSessionId) {
    return <p className="muted file-hint">左侧选择或创建一个会话后，可以在这里维护当前项目的待办。</p>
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
        <Input
          aria-label="待办内容"
          size="sm"
          value={text}
          onChange={setText}
          placeholder="添加待办…"
        />
        <button type="submit" className="primary" disabled={!text.trim() || busy}>
          添加
        </button>
      </form>

      {items.length === 0 ? (
        <p className="muted file-hint">当前项目还没有待办。</p>
      ) : (
        <ul className="side-todo-list">
          {items.map((item) => (
            <li key={item.id} className={`side-todo-item${item.done ? ' done' : ''}`}>
              <Checkbox
                checked={item.done}
                onChange={() => void toggle(item.id)}
                aria-label={item.done ? `已完成：${item.text}` : `未完成：${item.text}`}
              >
                {item.text}
              </Checkbox>
              <button type="button" className="side-todo-remove" title="删除这条待办" onClick={() => void remove(item.id)} aria-label={`删除待办：${item.text}`}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

