import { useEffect, useState } from 'react'
import { CHANNEL_VENDORS, type ChannelModelsResult, type ProviderType } from '@nioma/protocol'
import { CheckboxGroup, Input, Select } from '../ui'
import { presetOf, PROVIDER_GROUPS, type ChannelFormState } from '../lib/channel-presets'
import { formatIpcError } from '../lib/ipc-error'
import { CredentialProtectionNotice } from './CredentialProtectionNotice'

interface ChannelFormProps {
  initial: ChannelFormState
  /** Page header supplies the title on the settings sub-page; onboarding passes its own. */
  title?: string
  onSaved: () => void
  /** When omitted the cancel button is hidden (e.g. mandatory onboarding step). */
  onCancel?: () => void
  /** 未保存修改上报：设置页据此在切分区/返回前拦截确认；onboarding 不传。 */
  onDirtyChange?: (dirty: boolean) => void
}

/**
 * Shared create/edit channel form used by Settings and the onboarding wizard.
 * One channel is a credential + endpoint exposing several models: the list can
 * be pulled from the endpoint (`GET /models`), picked from the built-in
 * suggestions, or typed in by hand.
 */
export function ChannelForm({ initial, title, onSaved, onCancel, onDirtyChange }: ChannelFormProps): React.JSX.Element {
  const [form, setForm] = useState<ChannelFormState>(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [manualId, setManualId] = useState('')
  const [fetching, setFetching] = useState(false)
  const [fetched, setFetched] = useState<ChannelModelsResult | null>(null)

  // 与打开时的快照逐字段比：没动过就不算脏，空表单切走不该拦人。
  const dirty = JSON.stringify(form) !== JSON.stringify(initial)
  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [dirty, onDirtyChange])

  const vendor = CHANNEL_VENDORS[form.provider]

  function setModels(models: string[]): void {
    setForm((previous) => ({ ...previous, models }))
  }

  function addModel(raw: string): void {
    const id = raw.trim()
    if (!id) return
    setForm((previous) =>
      previous.models.includes(id) ? previous : { ...previous, models: [...previous.models, id] },
    )
    setManualId('')
  }

  function removeModel(id: string): void {
    setForm((previous) => ({ ...previous, models: previous.models.filter((item) => item !== id) }))
  }

  function changeProvider(provider: ProviderType): void {
    const preset = presetOf(provider)
    // Fill the vendor's endpoint for a new channel; editing an existing one
    // only switches the protocol so a hand-tuned Base URL is not clobbered.
    const isNew = !form.id
    // Gateways ignore a hand-typed Base URL (the catalog routes per model),
    // so switching to one always takes its preset instead of a stale address.
    const forceBaseUrl = isNew || CHANNEL_VENDORS[provider].gateway === true
    setFetched(null)
    setForm((previous) => ({
      ...previous,
      provider,
      label: isNew ? preset.label : previous.label,
      baseUrl: forceBaseUrl ? preset.baseUrl : previous.baseUrl,
      models: isNew ? (preset.modelId ? [preset.modelId] : []) : previous.models,
    }))
  }

  async function fetchModels(): Promise<void> {
    setFetching(true)
    setError('')
    try {
      const result = await window.nioma.channels.models({
        provider: form.provider,
        baseUrl: form.baseUrl,
        channelId: form.id,
        apiKey: form.apiKey.trim() || undefined,
      })
      setFetched(result)
    } catch (cause) {
      setFetched(null)
      setError(formatIpcError(cause, '获取模型列表失败'))
    } finally {
      setFetching(false)
    }
  }

  async function save(): Promise<void> {
    setSaving(true)
    setError('')
    if (form.models.length === 0) {
      setError('请至少添加一个模型')
      setSaving(false)
      return
    }
    try {
      await window.nioma.channels.save({
        id: form.id,
        provider: form.provider,
        label: form.label,
        baseUrl: form.baseUrl,
        models: form.models,
        apiKey: form.apiKey.trim() || undefined,
      })
      onSaved()
    } catch (cause) {
      setError(formatIpcError(cause))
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
      {title ? <h2>{title}</h2> : null}

      <CredentialProtectionNotice />

      {error ? <div className="alert error">{error}</div> : null}

      <div className="channel-field">
        <span>供应商 / 协议</span>
        <Select
          aria-label="供应商 / 协议"
          value={form.provider}
          onChange={(value) => changeProvider(value as ProviderType)}
          options={PROVIDER_GROUPS.map((group) => ({
            label: group.label,
            options: group.options.map((option) => ({
              value: option.value,
              label: option.label,
              ...(option.hint ? { description: option.hint } : {}),
            })),
          }))}
        />
        <small className="field-hint">
          {vendor.api === 'anthropic-messages'
            ? '按 Anthropic Messages 协议调用（x-api-key）。'
            : '按 OpenAI Chat Completions 协议调用（Bearer）。'}
        </small>
      </div>

      <label>
        <span>显示名称</span>
        <Input
          aria-label="显示名称"
          value={form.label}
          onChange={(value) => setForm({ ...form, label: value })}
          placeholder="例如：DeepSeek 主力"
        />
      </label>

      <label>
        <span>Base URL{vendor.gateway ? '（网关自动匹配）' : ''}</span>
        <Input
          aria-label="Base URL"
          value={form.baseUrl}
          onChange={(value) => setForm({ ...form, baseUrl: value })}
          placeholder={vendor.baseUrl || 'https://your-endpoint/v1'}
          // Gateways route each model to its own endpoint; a hand-edited URL
          // would be ignored, so the field is informational only.
          disabled={vendor.gateway === true}
        />
        {vendor.hint ? <small className="field-hint">{vendor.hint}</small> : null}
      </label>

      <div className="model-field">
        <div className="model-field-head">
          <span>模型（{form.models.length}）</span>
          <button
            type="button"
            className="ghost model-fetch"
            onClick={() => void fetchModels()}
            disabled={fetching || !form.baseUrl.trim()}
            title="向接口请求模型列表；失败时回落到内置建议"
          >
            {fetching ? '获取中…' : '从接口获取模型'}
          </button>
        </div>

        {form.models.length > 0 ? (
          <ul className="model-chips" aria-label="已添加的模型">
            {form.models.map((id) => (
              <li key={id} className="model-chip" title={id}>
                <span>{id}</span>
                <button
                  type="button"
                  aria-label={`移除模型 ${id}`}
                  title="从渠道中移除该模型"
                  onClick={() => removeModel(id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted model-empty">还没有模型：从接口获取，或在下面手动填写。</p>
        )}

        <div className="model-manual">
          <Input
            aria-label="手动输入模型 ID"
            value={manualId}
            onChange={setManualId}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              addModel(manualId)
            }}
            placeholder="手动填写模型 ID，例如 deepseek-flash"
          />
          <button type="button" onClick={() => addModel(manualId)} disabled={!manualId.trim()}>
            添加
          </button>
        </div>

        {fetched ? (
          <div className="model-candidates">
            <p className="field-hint">
              {fetched.source === 'api'
                ? `接口返回 ${fetched.models.length} 个模型，勾选要加入渠道的项。`
                : `已列出内置建议 ${fetched.models.length} 个。`}
              {fetched.message ? ` ${fetched.message}` : ''}
            </p>
            <CheckboxGroup
              aria-label="可选模型"
              className="model-candidate-grid"
              direction="horizontal"
              // Only the fetched ids are governed here; models added by hand
              // stay selected and are merged back after the toggle.
              value={form.models.filter((id) => fetched.models.includes(id))}
              onChange={(next) =>
                setModels([
                  ...new Set([
                    ...form.models.filter((id) => !fetched.models.includes(id)),
                    ...next,
                  ]),
                ])
              }
              options={fetched.models.map((id) => ({ value: id, label: id }))}
            />
            <div className="model-candidate-actions">
              <button
                type="button"
                className="ghost"
                onClick={() => setModels([...new Set([...form.models, ...(fetched?.models ?? [])])])}
              >
                全选
              </button>
              <button type="button" className="ghost" onClick={() => setModels([])}>
                清空
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <label>
        <span>API Key{vendor.requiresKey ? '' : '（可留空）'}</span>
        <Input
          aria-label="API Key"
          type="password"
          autoComplete="off"
          value={form.apiKey}
          onChange={(value) => setForm({ ...form, apiKey: value })}
          placeholder={
            form.id
              ? '留空则不修改已保存的 Key'
              : vendor.requiresKey
                ? '粘贴 API Key'
                : '本地或免鉴权服务可留空'
          }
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
