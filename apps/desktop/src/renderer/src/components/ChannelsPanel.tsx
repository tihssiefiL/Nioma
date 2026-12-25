import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { CHANNEL_VENDORS, providerLabel, providerRequiresKey } from '@nioma/protocol'
import type { ChannelPublic, ChannelTestResult } from '@nioma/protocol'
import { createEmptyForm, type ChannelFormState } from '../lib/channel-presets'
import { ChannelForm } from './ChannelForm'
import { CredentialProtectionNotice } from './CredentialProtectionNotice'
import { confirm } from '../ui'
import { settingsFormDirtyAtom } from '../atoms/app-view-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { confirmDiscardUnsaved } from '../lib/settings-feedback'

/**
 * Model channel management. The list is one page; adding/editing opens its own
 * page (with a back link) instead of unfolding a form under the list.
 */
export function ChannelsPanel(): React.JSX.Element {
  const [channels, setChannels] = useState<ChannelPublic[]>([])
  // 首次读取完成前不画空态：避免「还没有配置渠道」闪一下再跳成列表。
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState<ChannelFormState | null>(null)
  const [error, setError] = useState('')
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, ChannelTestResult>>({})
  const formDirty = useAtomValue(settingsFormDirtyAtom)
  const setFormDirty = useSetAtom(settingsFormDirtyAtom)

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh(): Promise<void> {
    try {
      setChannels(await window.nioma.channels.list())
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setLoading(false)
    }
  }

  /** 子页返回/取消：脏表单先确认，不能静默丢草稿。 */
  async function closeForm(): Promise<void> {
    if (formDirty) {
      const ok = await confirmDiscardUnsaved()
      if (!ok) return
      setFormDirty(false)
    }
    setForm(null)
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
      models: [...channel.models],
      apiKey: '',
    })
  }

  async function remove(id: string): Promise<void> {
    const ok = await confirm({
      title: '删除这个渠道？',
      content: '已保存的 API Key 也会一并删除，之后需要重新填写。',
      tone: 'danger',
      okText: '删除',
    })
    if (!ok) return

    try {
      await window.nioma.channels.remove(id)
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause))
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
        [id]: { ok: false, message: formatIpcError(cause) },
      }))
    } finally {
      setTestingId(null)
    }
  }

  if (form) {
    return (
      <section className="settings">
        <header className="settings-header settings-subpage">
          <div>
            <button
              type="button"
              className="ghost settings-back-link"
              onClick={() => void closeForm()}
            >
              ← 模型渠道
            </button>
            <h1>{form.id ? '编辑渠道' : '添加渠道'}</h1>
            <p className="muted">
              一个渠道是一套凭据加一个端点，可以暴露多个模型；对话里选的是「渠道 × 模型」。
            </p>
          </div>
        </header>

        {error ? <div className="alert error">{error}</div> : null}

        <ChannelForm
          key={form.id ?? 'create'}
          initial={form}
          onSaved={() => {
            setForm(null)
            void refresh()
          }}
          onCancel={() => void closeForm()}
          onDirtyChange={setFormDirty}
        />
      </section>
    )
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>模型渠道</h2>
          <p className="muted">
            API Key 用本机系统保护的密钥加密保存（AES-256-GCM），不会上传，也不会回显。
          </p>
        </div>
        <button type="button" className="primary" onClick={openCreate}>
          添加渠道
        </button>
      </header>

      <CredentialProtectionNotice />

      {error ? <div className="alert error">{error}</div> : null}

      {loading ? (
        <p className="muted">正在读取渠道…</p>
      ) : channels.length === 0 ? (
        <div className="empty">
          <p>还没有配置渠道。</p>
          <p className="muted">
            选一个内置供应商填入 Key 即可开始；其他端点用「OpenAI 兼容 / Anthropic 兼容」接入。
          </p>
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
                    <span className="badge">{providerLabel(channel.provider)}</span>
                    <span
                      className={
                        channel.hasApiKey || !providerRequiresKey(channel.provider)
                          ? 'key-ok'
                          : 'key-warn'
                      }
                    >
                      {channel.hasApiKey
                        ? 'Key 已保存'
                        : providerRequiresKey(channel.provider)
                          ? '未配置 Key'
                          : '无需 Key'}
                    </span>
                  </div>
                  <div className="muted">
                    {channel.models.length > 0
                      ? `${channel.models.length} 个模型 · ${channel.models.slice(0, 3).join('、')}${
                          channel.models.length > 3 ? '…' : ''
                        }`
                      : '还没有模型'}
                    {' · '}
                    {channel.baseUrl}
                  </div>
                  {result ? (
                    <div className={result.ok ? 'test-ok' : 'test-fail'}>
                      {result.message}
                      {typeof result.latencyMs === 'number' ? ` · ${result.latencyMs}ms` : ''}
                    </div>
                  ) : null}
                </div>
                <div className="channel-actions">
                  {/* A gateway picks the endpoint per model, so a single
                      /models probe cannot say anything useful about it. */}
                  {CHANNEL_VENDORS[channel.provider]?.gateway ? null : (
                    <button
                      type="button"
                      onClick={() => void test(channel.id)}
                      disabled={testingId === channel.id}
                    >
                      {testingId === channel.id ? '测试中…' : '测试'}
                    </button>
                  )}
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
    </section>
  )
}