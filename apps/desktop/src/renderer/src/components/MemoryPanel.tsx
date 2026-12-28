import { useEffect, useState } from 'react'
import type { MemoryItem, MemorySource } from '@nioma/protocol'
import { Input, Select, Switch, Textarea, confirm } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

function sourceLabel(source: MemorySource): string {
  return source === 'user' ? '用户指定' : '系统推断'
}

function scopeLabel(item: MemoryItem): string {
  if (item.sessionId) return `会话（${item.sessionId.slice(0, 8)}）`
  if (item.projectId) return `项目（${item.projectId.slice(0, 8)}）`
  return '全局'
}

function statusOf(item: MemoryItem): 'active' | 'invalid' | 'pending' | 'disabled' {
  if (item.disabled === true) return 'disabled'
  if (item.invalidatedAt !== undefined || item.supersededBy !== undefined) return 'invalid'
  if (item.needsConfirmation === true || item.legacyInferred === true) return 'pending'
  return 'active'
}

type ScopeFilter = 'all' | 'global' | 'project' | 'session' | 'inactive'

export function MemoryPanel(): React.JSX.Element {
  const [items, setItems] = useState<MemoryItem[]>([])
  // 首次读取完成前不画空态：避免「还没有记忆条目」闪一下再跳成列表。
  const [loading, setLoading] = useState(true)
  const [enabled, setEnabled] = useState(true)
  const [text, setText] = useState('')
  const [source, setSource] = useState<MemorySource>('user')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')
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
      if (typeof window.nioma.memory.status === 'function') {
        const status = await window.nioma.memory.status()
        setEnabled(status.enabled)
      }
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

  async function toggleEnabled(next: boolean): Promise<void> {
    try {
      const status = await window.nioma.memory.setEnabled(next)
      setEnabled(status.enabled)
      await refresh()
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
      if (editingId) {
        await window.nioma.memory.update(editingId, { text: value, source, confirmed: true })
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

  async function toggleItem(item: MemoryItem): Promise<void> {
    try {
      await window.nioma.memory.update(item.id, { disabled: item.disabled !== true })
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  async function confirmItem(item: MemoryItem): Promise<void> {
    try {
      await window.nioma.memory.update(item.id, {
        legacyInferred: item.legacyInferred ? false : undefined,
        needsConfirmation: false,
        confirmed: true,
      })
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  const keyword = search.trim().toLowerCase()
  const visibleItems = items.filter((item) => {
    if (keyword && !item.text.toLowerCase().includes(keyword) && !scopeLabel(item).toLowerCase().includes(keyword)) {
      return false
    }
    const status = statusOf(item)
    if (scopeFilter === 'global') return !item.sessionId && !item.projectId
    if (scopeFilter === 'project') return !!item.projectId
    if (scopeFilter === 'session') return !!item.sessionId
    if (scopeFilter === 'inactive') return status !== 'active'
    return true
  })

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>长期记忆</h2>
          <p className="muted">
            条目化保存，每次对话按作用域与相关性有界注入。用户指定置信度 1.0，系统推断默认 0.6；修改会递增版本号。
          </p>
        </div>
      </header>

      <div className="memory-form-actions">
        <Switch
          checked={enabled}
          onChange={(next) => void toggleEnabled(next)}
          description="禁用后停止记忆注入、自动推断与模型记忆工具写入；已有条目保留，可随时重新启用。"
        >
          启用长期记忆
        </Switch>
      </div>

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

      <div className="memory-form-actions">
        <Input
          aria-label="搜索记忆"
          type="search"
          size="sm"
          value={search}
          onChange={setSearch}
          placeholder="搜索记忆内容或范围"
        />
        <Select
          aria-label="筛选记忆范围"
          value={scopeFilter}
          onChange={(value) => setScopeFilter(value as ScopeFilter)}
          options={[
            { value: 'all', label: '全部条目' },
            { value: 'global', label: '全局' },
            { value: 'project', label: '项目' },
            { value: 'session', label: '会话' },
            { value: 'inactive', label: '失效 / 待确认' },
          ]}
        />
      </div>

      {!enabled ? (
        <div className="alert">长期记忆已禁用：当前不会注入模型，也不会自动写入。</div>
      ) : null}

      {loading ? (
        <p className="muted">正在读取记忆…</p>
      ) : visibleItems.length === 0 ? (
        <div className="empty">
          <p>{items.length === 0 ? '还没有记忆条目。' : '没有匹配当前筛选条件的记忆。'}</p>
          <p className="muted">添加后，Agent 会在每次任务里参考这些事实。</p>
        </div>
      ) : (
        <ul className="memory-list">
          {visibleItems.map((item) => {
            const status = statusOf(item)
            return (
              <li key={item.id} className="memory-item">
                <div className="memory-main">
                  <div className="memory-text">{item.text}</div>
                  <div className="memory-meta">
                    <span className="badge">{scopeLabel(item)}</span>
                    <span className="badge">{sourceLabel(item.source)}</span>
                    {item.legacyInferred ? <span className="badge">旧版推断 · 待确认</span> : null}
                    {item.needsConfirmation && !item.legacyInferred ? (
                      <span className="badge">冲突 · 待确认</span>
                    ) : null}
                    {status === 'invalid' ? (
                      <span className="badge" title={item.supersededBy ? `被 ${item.supersededBy} 替代` : undefined}>
                        已失效
                      </span>
                    ) : null}
                    {status === 'disabled' ? <span className="badge">已停用</span> : null}
                    <span>置信度 {item.confidence.toFixed(2)}</span>
                    <span>v{item.version}</span>
                    <span>更新于 {new Date(item.updatedAt).toLocaleString()}</span>
                  </div>
                </div>
                <div className="memory-actions">
                  {status === 'pending' ? (
                    <button type="button" onClick={() => void confirmItem(item)}>
                      确认有效
                    </button>
                  ) : null}
                  {status === 'active' || status === 'disabled' ? (
                    <button type="button" onClick={() => void toggleItem(item)}>
                      {status === 'disabled' ? '启用' : '停用'}
                    </button>
                  ) : null}
                  <button type="button" onClick={() => startEdit(item)}>
                    编辑
                  </button>
                  <button type="button" className="danger" onClick={() => void remove(item.id)}>
                    删除
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
