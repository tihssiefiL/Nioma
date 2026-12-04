import { useEffect, useState } from 'react'
import type {
  ChannelPublic,
  ChannelTestResult,
  ProviderType,
} from '@nioma/protocol'
import { MemoryPanel } from './MemoryPanel'
import { SkillsPanel } from './SkillsPanel'

const PRESETS: Record<ProviderType, { label: string; baseUrl: string; modelId: string }> = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-chat',
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-4.1',
  },
  anthropic: {
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-sonnet-4-5',
  },
  custom: {
    label: '自定义',
    baseUrl: '',
    modelId: '',
  },
}

const PROVIDER_OPTIONS: Array<{ value: ProviderType; label: string }> = [
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'custom', label: '自定义（OpenAI 兼容）' },
]

interface FormState {
  id?: string
  provider: ProviderType
  label: string
  baseUrl: string
  modelId: string
  apiKey: string
}

function createEmptyForm(): FormState {
  return {
    provider: 'deepseek',
    label: PRESETS.deepseek.label,
    baseUrl: PRESETS.deepseek.baseUrl,
    modelId: PRESETS.deepseek.modelId,
    apiKey: '',
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

export function SettingsView(): React.JSX.Element {
  const [channels, setChannels] = useState<ChannelPublic[]>([])
  const [form, setForm] = useState<FormState | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, ChannelTestResult>>({})

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh(): Promise<void> {
    try {
      setChannels(await window.nioma.channels.list())
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  function openCreate(): void {
    setError('')
    setForm(createEmptyForm())
  }

  function openEdit(channel: ChannelPublic): void {
    setError('')
    setForm({
      id: channel.id,
      provider: channel.provider,
      label: channel.label,
      baseUrl: channel.baseUrl,
      modelId: channel.modelId,
      apiKey: '',
    })
  }

  function changeProvider(provider: ProviderType): void {
    if (!form) return

    const preset = PRESETS[provider]
    const isNew = !form.id
    setForm({
      ...form,
      provider,
      label: isNew ? preset.label : form.label,
      baseUrl: isNew ? preset.baseUrl : form.baseUrl,
      modelId: isNew ? preset.modelId : form.modelId,
    })
  }

  async function save(): Promise<void> {
    if (!form) return

    setSaving(true)
    setError('')

    try {
      await window.nioma.channels.save({
        id: form.id,
        provider: form.provider,
        label: form.label,
        baseUrl: form.baseUrl,
        modelId: form.modelId,
        apiKey: form.apiKey.trim() || undefined,
      })
      setForm(null)
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  async function remove(id: string): Promise<void> {
    if (!window.confirm('删除这个渠道？已保存的 API Key 也会一并删除。')) return

    try {
      await window.nioma.channels.remove(id)
      await refresh()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function test(id: string): Promise<void> {
    setTestingId(id)
    try {
      const result = await window.nioma.channels.test(id)
      setTestResults((previous) => ({ ...previous, [id]: result }))
    } catch (cause) {
      setTestResults((previous) => ({
        ...previous,
        [id]: { ok: false, message: errorMessage(cause) },
      }))
    } finally {
      setTestingId(null)
    }
  }

  return (
    <section className="settings">
      <header className="settings-header">
        <div>
          <h1>模型配置</h1>
          <p className="muted">
            API Key 使用本地密钥加密保存在本机（AES-256-GCM，master.key 权限 600），不会上传，也不会回显。
          </p>
        </div>
        <button type="button" className="primary" onClick={openCreate}>
          添加渠道
        </button>
      </header>

      {error ? <div className="alert error">{error}</div> : null}

      {channels.length === 0 ? (
        <div className="empty">
          <p>还没有配置渠道。</p>
          <p className="muted">添加一个 DeepSeek、OpenAI 或自定义 OpenAI 兼容端点即可开始。</p>
        </div>
      ) : (
        <div className="channel-list">
          {channels.map((channel) => {
            const result = testResults[channel.id]
            return (
              <article className="channel-card" key={channel.id}>
                <div className="channel-main">
                  <div className="channel-title">
                    <strong>{channel.label}</strong>
                    <span className="badge">{channel.provider}</span>
                    <span className={channel.hasApiKey ? 'key-ok' : 'key-warn'}>
                      {channel.hasApiKey ? 'Key 已保存' : '未配置 Key'}
                    </span>
                  </div>
                  <div className="muted">
                    {channel.modelId} · {channel.baseUrl}
                  </div>
                  {result ? (
                    <div className={result.ok ? 'test-ok' : 'test-fail'}>
                      {result.message}
                      {typeof result.latencyMs === 'number' ? ` · ${result.latencyMs}ms` : ''}
                    </div>
                  ) : null}
                </div>
                <div className="channel-actions">
                  <button
                    type="button"
                    onClick={() => void test(channel.id)}
                    disabled={testingId === channel.id}
                  >
                    {testingId === channel.id ? '测试中…' : '测试'}
                  </button>
                  <button type="button" onClick={() => openEdit(channel)}>
                    编辑
                  </button>
                  <button type="button" className="danger" onClick={() => void remove(channel.id)}>
                    删除
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {form ? (
        <form
          className="channel-form"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <h2>{form.id ? '编辑渠道' : '添加渠道'}</h2>

          <label>
            <span>Provider</span>
            <select
              aria-label="Provider"
              value={form.provider}
              onChange={(event) => changeProvider(event.target.value as ProviderType)}
            >
              {PROVIDER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>显示名称</span>
            <input
              aria-label="显示名称"
              value={form.label}
              onChange={(event) => setForm({ ...form, label: event.target.value })}
              placeholder="例如：DeepSeek 主力"
            />
          </label>

          <label>
            <span>Base URL</span>
            <input
              aria-label="Base URL"
              value={form.baseUrl}
              onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
              placeholder="https://api.deepseek.com/v1"
            />
          </label>

          <label>
            <span>模型 ID</span>
            <input
              aria-label="模型 ID"
              value={form.modelId}
              onChange={(event) => setForm({ ...form, modelId: event.target.value })}
              placeholder="deepseek-chat"
            />
          </label>

          <label>
            <span>API Key</span>
            <input
              aria-label="API Key"
              type="password"
              autoComplete="off"
              value={form.apiKey}
              onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
              placeholder={form.id ? '留空则不修改已保存的 Key' : '粘贴 API Key'}
            />
          </label>

          <div className="form-actions">
            <button type="button" onClick={() => setForm(null)}>
              取消
            </button>
            <button type="submit" className="primary" disabled={saving}>
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      ) : null}

      <MemoryPanel />
      <SkillsPanel />
    </section>
  )
}
