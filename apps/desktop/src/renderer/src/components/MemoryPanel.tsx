import { useEffect, useState } from 'react'
import type { MemoryItem, MemorySource } from '@nioma/protocol'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

function sourceLabel(source: MemorySource): string {
  return source === 'user' ? '用户指定' : '系统推断'
}

export function MemoryPanel(): React.JSX.Element {
  const [items, setItems] = useState<MemoryItem[]>([])
  const [text, setText] = useState('')
  const [source, setSource] = useState<MemorySource>('user')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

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

  function resetForm(): void {
    setText('')
    setSource('user')
    setEditingId(null)
  }

  async function submit(): Promise<void> {
    const value = text.trim()
    if (!value || busy) return

    setBusy(true)
    setError('')
    try {
      if (editingId) {
        await window.nioma.memory.update(editingId, { text: value, source })
      } else {
        await window.nioma.memory.add({ text: value, source })
      }
      resetForm()
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  function startEdit(item: MemoryItem): void {
    setEditingId(item.id)
    setText(item.text)
    setSource(item.source)
    setError('')
  }

  async function remove(id: string): Promise<void> {
    if (!window.confirm('删除这条记忆？')) return
    try {
      await window.nioma.memory.remove(id)
      if (editingId === id) resetForm()
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>长期记忆</h2>
          <p className="muted">
            条目化保存，每次对话自动注入。用户指定置信度 1.0，系统推断默认 0.6；修改会递增版本号。
          </p>
        </div>
      </header>

      {error ? <div className="alert error">{error}</div> : null}

      <form
        className="memory-form"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <textarea
          aria-label="记忆内容"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="例如：用户称呼牛马，沟通风格戏谑，要求真实环境验证。"
          rows={2}
        />
        <div className="memory-form-actions">
          <select
            aria-label="记忆来源"
            value={source}
            onChange={(event) => setSource(event.target.value as MemorySource)}
          >
            <option value="user">用户指定</option>
            <option value="inferred">系统推断</option>
          </select>
          {editingId ? (
            <button type="button" onClick={resetForm}>
              取消编辑
            </button>
          ) : null}
          <button type="submit" className="primary" disabled={!text.trim() || busy}>
            {busy ? '保存中…' : editingId ? '更新记忆' : '添加记忆'}
          </button>
        </div>
      </form>

      {items.length === 0 ? (
        <div className="empty">
          <p>还没有记忆条目。</p>
          <p className="muted">添加后，Agent 会在每次任务里参考这些事实。</p>
        </div>
      ) : (
        <ul className="memory-list">
          {items.map((item) => (
            <li key={item.id} className="memory-item">
              <div className="memory-main">
                <div className="memory-text">{item.text}</div>
                <div className="memory-meta">
                  <span className="badge">{sourceLabel(item.source)}</span>
                  <span>置信度 {item.confidence.toFixed(2)}</span>
                  <span>v{item.version}</span>
                </div>
              </div>
              <div className="memory-actions">
                <button type="button" onClick={() => startEdit(item)}>
                  编辑
                </button>
                <button type="button" className="danger" onClick={() => void remove(item.id)}>
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}