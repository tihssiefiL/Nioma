import { useEffect, useMemo, useState } from 'react'
import type {
  PluginConfigInput,
  PluginConfigProperty,
  PluginConfigState,
  PluginConfiguration,
} from '@nioma/protocol'
import { Input, Select, Switch, Textarea, notify } from '../../ui'
import { pluginsBridge } from '../../atoms/plugin-atoms'
import { formatIpcError } from '../../lib/ipc-error'

export interface PluginConfigFormProps {
  pluginId: string
  configuration: PluginConfiguration
  /** 宿主返回的配置状态：values 已回退默认值，secretsSet 仅列已保存的敏感字段名。 */
  state: PluginConfigState
  /** 保存成功后的新状态；调用方据此刷新详情并重新带入状态。 */
  onSaved?: (next: PluginConfigState) => void
}

type DraftValue = string | boolean

function initialDrafts(
  entries: Array<[string, PluginConfigProperty]>,
  values: Record<string, string | number | boolean>,
): Record<string, DraftValue> {
  const drafts: Record<string, DraftValue> = {}
  for (const [key, property] of entries) {
    if (property.type === 'secret') {
      drafts[key] = ''
      continue
    }
    const value = values[key] ?? property.default
    if (property.type === 'boolean') {
      drafts[key] = value === true
      continue
    }
    drafts[key] = value === undefined ? '' : String(value)
  }
  return drafts
}

/**
 * 按 `configuration.properties` 自动渲染的配置表单。
 *
 * 敏感字段永不回显：只显示「已设置 / 未设置」，输入框留空表示不修改；
 * 「清除」先记为待清除，保存时通过 `clearSecrets` 一并提交。
 */
export function PluginConfigForm({
  pluginId,
  configuration,
  state,
  onSaved,
}: PluginConfigFormProps): React.JSX.Element {
  const entries = useMemo(
    () => Object.entries(configuration.properties),
    [configuration.properties],
  )
  const [drafts, setDrafts] = useState<Record<string, DraftValue>>(() =>
    initialDrafts(entries, state.values),
  )
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [clears, setClears] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // 宿主状态变化（保存成功、重新读取）时重新对齐表单；敏感输入只存在于本地草稿。
  useEffect(() => {
    setDrafts(initialDrafts(entries, state.values))
    setSecrets({})
    setClears({})
    setError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state])

  function setDraft(key: string, value: DraftValue): void {
    setDrafts((previous) => ({ ...previous, [key]: value }))
    if (error) setError('')
  }

  function setSecret(key: string, value: string): void {
    setSecrets((previous) => ({ ...previous, [key]: value }))
    if (value !== '') {
      setClears((previous) => (previous[key] ? { ...previous, [key]: false } : previous))
    }
    if (error) setError('')
  }

  function setClear(key: string, clearing: boolean): void {
    setClears((previous) => ({ ...previous, [key]: clearing }))
    if (clearing) setSecrets((previous) => ({ ...previous, [key]: '' }))
    if (error) setError('')
  }

  function buildInput(): { input?: PluginConfigInput; error?: string } {
    const values: Record<string, string | number | boolean> = {}
    const secretValues: Record<string, string> = {}
    const clearKeys: string[] = []
    const missing: string[] = []
    const invalid: string[] = []

    for (const [key, property] of entries) {
      if (property.type === 'secret') {
        const secret = secrets[key] ?? ''
        if (secret.length > 0) secretValues[key] = secret
        else if (clears[key]) clearKeys.push(key)
        continue
      }
      if (property.type === 'boolean') {
        values[key] = drafts[key] === true
        continue
      }
      const draft = drafts[key]
      const raw = typeof draft === 'string' ? draft : ''
      if (property.type === 'number') {
        const trimmed = raw.trim()
        if (!trimmed) {
          if (property.required && property.default === undefined) missing.push(property.title)
          continue
        }
        const parsed = Number(trimmed)
        if (!Number.isFinite(parsed)) {
          invalid.push(`「${property.title}」必须是数字`)
          continue
        }
        values[key] = parsed
        continue
      }
      if (raw === '') {
        const hasDefault = property.default !== undefined
        if (property.required && !hasDefault) {
          missing.push(property.title)
          continue
        }
        // 可选文本字段：已保存过值时才发送空串，让用户可以清空；
        // select 的空串不在 options 内，只能省略（清空即回退默认）。
        const existing = state.values[key]
        if (
          (property.type === 'string' || property.type === 'textarea') &&
          existing !== undefined &&
          existing !== ''
        ) {
          values[key] = ''
        }
        continue
      }
      values[key] = raw
    }

    if (invalid.length > 0) return { error: invalid.join('；') }
    if (missing.length > 0) {
      return { error: `请填写必填项：${[...new Set(missing)].join('、')}` }
    }
    const input: PluginConfigInput = { values }
    if (Object.keys(secretValues).length > 0) input.secrets = secretValues
    if (clearKeys.length > 0) input.clearSecrets = clearKeys
    return { input }
  }

  async function save(): Promise<void> {
    if (busy) return
    const built = buildInput()
    if (!built.input) {
      setError(built.error ?? '配置不完整')
      return
    }
    setBusy(true)
    setError('')
    try {
      const next = await pluginsBridge().updateConfig(pluginId, built.input)
      setDrafts(initialDrafts(entries, next.values))
      setSecrets({})
      setClears({})
      notify.success({ title: '插件配置已保存' })
      onSaved?.(next)
    } catch (cause) {
      const message = formatIpcError(cause, '保存配置失败')
      setError(message)
      notify.error({ title: '保存插件配置失败', description: message })
    } finally {
      setBusy(false)
    }
  }

  function renderControl(key: string, property: PluginConfigProperty): React.JSX.Element {
    const draft = drafts[key]
    const raw = typeof draft === 'string' ? draft : ''

    switch (property.type) {
      case 'boolean':
        return (
          <Switch
            checked={draft === true}
            disabled={busy}
            onChange={(checked) => setDraft(key, checked)}
            aria-label={property.title}
          />
        )
      case 'select':
        return (
          <Select
            size="sm"
            placeholder={property.placeholder ?? '请选择'}
            value={raw !== '' ? raw : undefined}
            options={(property.options ?? []).map((option) => ({
              value: option,
              label: option,
            }))}
            onChange={(value) => setDraft(key, value ?? '')}
            clearable={!property.required}
            disabled={busy}
            aria-label={property.title}
            emptyText="没有可选项"
          />
        )
      case 'textarea':
        return (
          <Textarea
            value={raw}
            onChange={(value) => setDraft(key, value)}
            rows={3}
            placeholder={property.placeholder}
            maxLength={4000}
            disabled={busy}
            aria-label={property.title}
          />
        )
      case 'number':
        return (
          <Input
            inputMode="numeric"
            value={raw}
            onChange={(value) => setDraft(key, value)}
            placeholder={property.placeholder ?? '输入数字'}
            disabled={busy}
            aria-label={property.title}
          />
        )
      case 'secret': {
        const wasSet = state.secretsSet.includes(key)
        const value = secrets[key] ?? ''
        const willClear = clears[key] === true
        const status =
          value !== ''
            ? '保存后更新'
            : willClear
              ? '保存后清除'
              : wasSet
                ? '已设置'
                : '未设置'
        const statusClass =
          value !== '' || (wasSet && !willClear)
            ? ' is-set'
            : willClear
              ? ' is-clear'
              : ''
        const placeholder = willClear
          ? '保存后清除已保存的值'
          : wasSet
            ? '留空则不修改'
            : (property.placeholder ?? '输入敏感值')
        return (
          <div className="plugin-config-secret-row">
            <Input
              type="password"
              autoComplete="new-password"
              value={value}
              onChange={(next) => setSecret(key, next)}
              placeholder={placeholder}
              maxLength={4000}
              disabled={busy}
              aria-label={property.title}
            />
            <span className={`plugin-config-secret-state${statusClass}`}>{status}</span>
            {willClear ? (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => setClear(key, false)}
              >
                撤销清除
              </button>
            ) : wasSet ? (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => setClear(key, true)}
              >
                清除
              </button>
            ) : value !== '' ? (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => setSecret(key, '')}
              >
                清空
              </button>
            ) : null}
          </div>
        )
      }
      default:
        return (
          <Input
            value={raw}
            onChange={(value) => setDraft(key, value)}
            placeholder={property.placeholder}
            maxLength={4000}
            disabled={busy}
            aria-label={property.title}
          />
        )
    }
  }

  const missingTitles = state.missing.map(
    (key) => configuration.properties[key]?.title ?? key,
  )

  return (
    <div className="plugin-config">
      {missingTitles.length > 0 ? (
        <div className="alert warn plugin-config-missing" role="status">
          还有必填配置未填写：{missingTitles.join('、')}。填写并保存后生效。
        </div>
      ) : null}

      <div className="plugin-config-fields">
        {entries.map(([key, property]) => (
          <div key={key} className="plugin-config-field">
            <div className="plugin-config-label-row">
              <span className="plugin-config-label">{property.title}</span>
              {property.required ? (
                <span className="plugin-config-required" aria-label="必填" title="必填">
                  *
                </span>
              ) : null}
              {property.type === 'secret' ? (
                <span className="plugin-config-kind">敏感</span>
              ) : null}
            </div>
            {property.description ? (
              <p className="plugin-config-desc">{property.description}</p>
            ) : null}
            {renderControl(key, property)}
          </div>
        ))}
      </div>

      <div className="plugin-config-actions">
        {error ? (
          <p className="plugin-config-error" role="alert">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          className="ui-button ui-button-primary"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? '保存中…' : '保存配置'}
        </button>
      </div>
    </div>
  )
}
