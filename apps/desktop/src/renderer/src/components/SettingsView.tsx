import { useEffect, useState } from 'react'
import type { ChannelPublic, ChannelTestResult } from '@nioma/protocol'
import { createEmptyForm, type ChannelFormState } from '../lib/channel-presets'
import { ChannelForm } from './ChannelForm'
import { MemoryPanel } from './MemoryPanel'
import { SkillsPanel } from './SkillsPanel'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

export function SettingsView(): React.JSX.Element {
  const [channels, setChannels] = useState<ChannelPublic[]>([])
  const [form, setForm] = useState<ChannelFormState | null>(null)
  const [error, setError] = useState('')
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
        <ChannelForm
          key={form.id ?? 'create'}
          initial={form}
          title={form.id ? '编辑渠道' : '添加渠道'}
          onSaved={() => {
            setForm(null)
            void refresh()
          }}
          onCancel={() => setForm(null)}
        />
      ) : null}

      <MemoryPanel />
      <SkillsPanel />
    </section>
  )
}
