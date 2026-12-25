import { useEffect, useState } from 'react'
import type { MemoryItem, MemorySource } from '@nioma/protocol'
import { Select, Textarea, confirm } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

function sourceLabel(source: MemorySource): string {
  return source === 'user' ? '用户指定' : '系统推断'
}

export function MemoryPanel(): React.JSX.Element {
  const [items, setItems] = useState<MemoryItem[]>([])
  // 首次读取完成前不画空态：避免「还没有记忆条目」闪一下再跳成列表。
  const [loading, setLoading] = useState(true)
  const [text, setText] = useState('')
  const [source, setSource] = useState<MemorySource>('user')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void refresh()
    // Agent 的 memory_* 工具写的是同一份存储：收到推送后重新拉取。
    return window.nioma.memory.onChanged(() => {
      void refresh()
    })
  }, [])

  async function refresh(): Promise<void> {
    try {
      setItems(await window.nioma.memory.list())
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setLoading(false)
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
      setError(formatIpcError(cause))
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
    const ok = await confirm({
      title: '删除这条记忆？',
      content: '删除后不会再参与后续对话，且无法恢复。',
      tone: 'danger',
      okText: '删除',
    })
    if (!ok) return
    try {
      await window.nioma.memory.remove(id)
      if (editingId === id) resetForm()
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause))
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
        <Textarea
          aria-label="记忆内容"
          value={text}
          onChange={setText}
          placeholder="例如：用户称呼牛马，沟通风格戏谑，要求真实环境验证。"
          rows={2}
        />
        <div className="memory-form-actions">
          <Select
            aria-label="记忆来源"
            value={source}
            onChange={(value) => setSource(value as MemorySource)}
            options={[
              { value: 'user', label: '用户指定' },
              { value: 'inferred', label: '系统推断' },
            ]}
          />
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

      {loading ? (
        <p className="muted">正在读取记忆…</p>
      ) : items.length === 0 ? (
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
                  {item.legacyInferred ? <span className="badge">旧版推断 · 待确认</span> : null}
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