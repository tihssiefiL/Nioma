import { useState } from 'react'
import type { ProviderType } from '@nioma/protocol'
import { PRESETS, PROVIDER_OPTIONS, type ChannelFormState } from '../lib/channel-presets'

interface ChannelFormProps {
  initial: ChannelFormState
  title: string
  onSaved: () => void
  /** When omitted the cancel button is hidden (e.g. mandatory onboarding step). */
  onCancel?: () => void
}

/** Shared create/edit channel form used by Settings and the onboarding wizard. */
export function ChannelForm({ initial, title, onSaved, onCancel }: ChannelFormProps): React.JSX.Element {
  const [form, setForm] = useState<ChannelFormState>(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  function changeProvider(provider: ProviderType): void {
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
      onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="channel-form"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <h2>{title}</h2>

      {error ? <div className="alert error">{error}</div> : null}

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
        {onCancel ? (
          <button type="button" onClick={onCancel}>
            取消
          </button>
        ) : null}
        <button type="submit" className="primary" disabled={saving}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </form>
  )
}