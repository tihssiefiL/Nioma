import { useEffect, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import {
  WORKER_CLIENT_KINDS,
  WORKER_CLIENT_KIND_LABELS,
  buildWorkerClientSnippet,
  type ChannelPublic,
  type WorkerClient,
  type WorkerClientKind,
  type WorkerConfig,
  type WorkerConfigSnapshot,
} from '@nioma/protocol'
import { projectsAtom } from '../atoms/project-atoms'
import { CheckboxGroup, Input, Modal, Select, Switch, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { WorkerTasksPanel } from './WorkerTasksPanel'

const APPROVAL_OPTIONS = [
  { value: 'manual', label: '人工审批（沿用现有审批弹层）' },
  { value: 'restricted_auto', label: '受限自动（推荐：授权内低风险自动，其余人工）' },
  { value: 'full_auto', label: '完全自动（不弹审批，授权边界仍生效）' },
]

function formatAt(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false }).slice(5)
}

interface TokenReveal {
  client: WorkerClient
  token: string
}

/**
 * 设置 → 外部接管（Worker Mode）。
 *
 * 允许外部 AI 工具（Codex / Claude Code / Cursor 等）通过本机 MCP 服务向 Nioma
 * 下发任务。Token 只在生成时显示一次，之后只存密文库。
 */
export function WorkerPanel(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const [snapshot, setSnapshot] = useState<WorkerConfigSnapshot | null>(null)
  const [draft, setDraft] = useState<WorkerConfig | null>(null)
  const [channels, setChannels] = useState<ChannelPublic[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [tokenReveal, setTokenReveal] = useState<TokenReveal | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [snippetKind, setSnippetKind] = useState<WorkerClientKind>('codex')
  const lastTokenRef = useRef<string | null>(null)

  async function refresh(adoptDraft = false): Promise<void> {
    try {
      const next = await window.nioma.worker.status()
      setSnapshot(next)
      setDraft((current) => (adoptDraft || !current ? next.config : current))
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh(true)
    void window.nioma.channels
      .list()
      .then(setChannels)
      .catch(() => undefined)
    return window.nioma.worker.onChanged(() => void refresh(false))
  }, [])

  function patchDraft(patch: Partial<WorkerConfig>): void {
    setDraft((current) => (current ? { ...current, ...patch } : current))
  }

  async function saveConfig(config: WorkerConfig, successTitle?: string): Promise<void> {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      const next = await window.nioma.worker.saveConfig(config)
      setSnapshot(next)
      setDraft(next.config)
      if (successTitle) notify.success({ title: successTitle })
    } catch (cause) {
      const message = formatIpcError(cause)
      setError(message)
      notify.error({ title: '保存失败', description: message })
    } finally {
      setSaving(false)
    }
  }

  async function copy(text: string, label: string): Promise<void> {
    try {
      await window.nioma.clipboard.write(text)
      notify.success({ title: `已复制${label}` })
    } catch (cause) {
      notify.error({ title: '复制失败', description: formatIpcError(cause) })
    }
  }

  async function revoke(client: WorkerClient): Promise<void> {
    const ok = await confirm({
      title: '撤销接入授权',
      content: `撤销「${client.name}」的授权后，它的 Token 立即失效，无法再向 Nioma 下发任务。`,
      okText: '撤销授权',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await window.nioma.worker.revokeClient(client.id)
      await refresh(false)
    } catch (cause) {
      notify.error({ title: '撤销失败', description: formatIpcError(cause) })
    }
  }

  async function regenerate(client: WorkerClient): Promise<void> {
    const ok = await confirm({
      title: '重新生成 Token',
      content: `「${client.name}」的旧 Token 会立即失效，需要在客户端里更新为新 Token。`,
      okText: '重新生成',
    })
    if (!ok) return
    setBusyId(client.id)
    try {
      const rotated = await window.nioma.worker.regenerateToken(client.id)
      if (rotated) {
        lastTokenRef.current = rotated.token
        setTokenReveal(rotated)
      }
      await refresh(false)
    } catch (cause) {
      notify.error({ title: '生成失败', description: formatIpcError(cause) })
    } finally {
      setBusyId(null)
    }
  }

  if (loading || !snapshot || !draft) {
    return (
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>外部接管</h2>
          </div>
        </header>
        {error ? <div className="alert error">{error}</div> : null}
        <p className="muted">正在读取外部接管配置…</p>
      </section>
    )
  }

  const selectedChannel = channels.find((channel) => channel.id === draft.channelId)
  const snippet = buildWorkerClientSnippet(
    snippetKind,
    snapshot.address,
    lastTokenRef.current ?? '<YOUR_TOKEN>',
  )

  return (
    <>
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>外部接管</h2>
            <p className="muted">
              允许外部 AI 工具（Codex、Claude Code、Cursor 等）通过本机 MCP 服务向 Nioma
              下发任务并获取执行结果。服务只监听本机地址，任务仍受项目授权边界约束。
            </p>
          </div>
          <Switch
            checked={draft.enabled}
            disabled={saving}
            onChange={(enabled) => void saveConfig({ ...draft, enabled }, enabled ? '外部接管已启用' : '外部接管已关闭')}
          >
            {draft.enabled ? '已启用' : '未启用'}
          </Switch>
        </header>

        {error ? <div className="alert error">{error}</div> : null}
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>连接配置</h2>
            <p className="muted">把地址与 Token 填入支持 Streamable HTTP MCP 的客户端。</p>
          </div>
        </header>
        <div className="worker-kv">
          <div className="worker-kv-row">
            <span className="worker-kv-label">服务状态</span>
            <span className="worker-kv-value">
              <span className={`worker-status ${snapshot.running ? 'is-on' : 'is-off'}`}>
                {snapshot.running ? '运行中' : '未运行'}
              </span>
              {snapshot.error ? <span className="muted">（{snapshot.error}）</span> : null}
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">服务地址</span>
            <span className="worker-kv-value">
              <code>{snapshot.address}</code>
              <button type="button" className="ghost" onClick={() => void copy(snapshot.address, '地址')}>
                复制
              </button>
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">队列</span>
            <span className="worker-kv-value muted">
              执行中 {snapshot.queue.running} · 排队 {snapshot.queue.queued} · 并发上限{' '}
              {snapshot.queue.maxConcurrent}
            </span>
          </div>
        </div>

        <div className="worker-subsection">
          <h3>快速接入</h3>
          <div className="worker-snippet-tabs">
            {WORKER_CLIENT_KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                className={`ghost${snippetKind === kind ? ' active' : ''}`}
                onClick={() => setSnippetKind(kind)}
              >
                {WORKER_CLIENT_KIND_LABELS[kind]}
              </button>
            ))}
            <button type="button" className="ghost" onClick={() => void copy(snippet, '配置片段')}>
              复制配置
            </button>
          </div>
          <pre className="worker-snippet">{snippet}</pre>
          <p className="muted">
            没有 Token 时把 <code>&lt;YOUR_TOKEN&gt;</code> 替换为下方生成的真实 Token。Token
            只在新生成时显示一次，请立即保存。
          </p>
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>接入客户端</h2>
            <p className="muted">
              每个客户端拥有独立 Token，可单独撤销；撤销或重新生成后旧 Token 立即失效。
            </p>
          </div>
          <button type="button" className="primary" onClick={() => setCreateOpen(true)}>
            生成 Token
          </button>
        </header>
        {snapshot.clients.length === 0 ? (
          <p className="muted">还没有接入客户端。点击「生成 Token」为 Codex 或其他 MCP 客户端创建凭据。</p>
        ) : (
          <ul className="schedule-list">
            {snapshot.clients.map((client) => (
              <li key={client.id} className="schedule-row">
                <div className="schedule-main">
                  <span className="schedule-title">{client.name}</span>
                  <span className="muted schedule-meta">
                    {WORKER_CLIENT_KIND_LABELS[client.kind]} · 创建于 {formatAt(client.createdAt)}
                    {client.lastUsedAt ? ` · 最近使用 ${formatAt(client.lastUsedAt)}` : ' · 尚未使用'}
                  </span>
                </div>
                <div className="schedule-actions">
                  <button
                    type="button"
                    className="ghost"
                    disabled={busyId === client.id}
                    onClick={() => void regenerate(client)}
                  >
                    重新生成
                  </button>
                  <button type="button" className="ghost danger-text" onClick={() => void revoke(client)}>
                    撤销授权
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>执行配置</h2>
            <p className="muted">外部任务默认使用的模型、并发与超时；单个任务可在下发时覆盖模型与超时。</p>
          </div>
        </header>
        <div className="schedule-form">
          <label>
            <span>默认模型渠道</span>
            <Select
              value={draft.channelId ?? ''}
              onChange={(value) => patchDraft({ channelId: typeof value === 'string' ? value : '', modelId: '' })}
              options={[
                { value: '', label: '跟随渠道列表第一个' },
                ...channels.map((channel) => ({ value: channel.id, label: channel.label })),
              ]}
              placeholder="选择模型渠道"
            />
          </label>
          <label>
            <span>默认模型</span>
            <Select
              value={draft.modelId ?? ''}
              onChange={(value) => patchDraft({ modelId: typeof value === 'string' ? value : '' })}
              options={[
                { value: '', label: '渠道第一个可用模型' },
                ...(selectedChannel?.models ?? []).map((model) => ({ value: model, label: model })),
              ]}
              placeholder={selectedChannel ? '选择模型' : '先选择渠道'}
              disabled={!selectedChannel || selectedChannel.models.length === 0}
            />
          </label>
          <label>
            <span>最大并发任务（1–10）</span>
            <Input
              value={String(draft.maxConcurrentTasks)}
              onChange={(value) => patchDraft({ maxConcurrentTasks: Number(value) || 0 })}
              inputMode="numeric"
            />
          </label>
          <label>
            <span>任务超时（分钟）</span>
            <Input
              value={String(Math.round(draft.timeoutSeconds / 60))}
              onChange={(value) => patchDraft({ timeoutSeconds: (Number(value) || 0) * 60 })}
              inputMode="numeric"
            />
          </label>
          <p className="muted">
            同一项目的写任务始终串行执行，避免多个任务同时改同一份文件；只读任务可并行。
          </p>
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>权限配置</h2>
            <p className="muted">未勾选的项目不会出现在外部工具的项目列表中；工具与命令权限在任务执行时收窄。</p>
          </div>
        </header>
        <div className="schedule-form">
          <div className="worker-field">
            <span>允许访问的项目</span>
            {projects.length === 0 ? (
              <p className="muted">还没有项目。先在 Nioma 里导入或创建项目。</p>
            ) : (
              <CheckboxGroup
                options={projects.map((project) => ({
                  value: project.id,
                  label: project.name,
                  description: project.root,
                }))}
                value={draft.allowedProjectIds}
                onChange={(value) => patchDraft({ allowedProjectIds: value })}
              />
            )}
          </div>
          <label>
            <span>执行审批策略</span>
            <Select
              value={draft.approvalPolicy}
              onChange={(value) =>
                patchDraft({
                  approvalPolicy:
                    value === 'manual' || value === 'full_auto' ? value : 'restricted_auto',
                })
              }
              options={APPROVAL_OPTIONS}
            />
          </label>
          <div className="worker-switches">
            <Switch
              checked={draft.allowFileWrite}
              onChange={(checked) => patchDraft({ allowFileWrite: checked })}
              description="关闭后外部任务一律按只读处理"
            >
              允许修改文件
            </Switch>
            <Switch
              checked={draft.allowCommands}
              onChange={(checked) => patchDraft({ allowCommands: checked })}
              description="关闭后移除 bash / shell 工具"
            >
              允许执行命令
            </Switch>
            <Switch
              checked={draft.allowExternalMcp}
              onChange={(checked) => patchDraft({ allowExternalMcp: checked })}
              description="允许外部任务调用已启用的 MCP 服务器"
            >
              允许调用外部 MCP
            </Switch>
          </div>
          <div className="worker-save-row">
            <button
              type="button"
              className="primary"
              disabled={saving}
              onClick={() => void saveConfig(draft, '配置已保存')}
            >
              保存配置
            </button>
          </div>
        </div>
      </section>

      <WorkerTasksPanel />

      {createOpen ? (
        <CreateClientModal
          onClose={() => setCreateOpen(false)}
          onCreated={(reveal) => {
            lastTokenRef.current = reveal.token
            setSnippetKind(reveal.client.kind)
            setTokenReveal(reveal)
            setCreateOpen(false)
            void refresh(false)
          }}
        />
      ) : null}

      {tokenReveal ? (
        <TokenRevealModal
          reveal={tokenReveal}
          address={snapshot.address}
          onClose={() => setTokenReveal(null)}
          onCopy={(text, label) => void copy(text, label)}
        />
      ) : null}
    </>
  )
}

function CreateClientModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (reveal: TokenReveal) => void
}): React.JSX.Element {
  const [kind, setKind] = useState<WorkerClientKind>('codex')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function create(): Promise<void> {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      onCreated(await window.nioma.worker.createClient(kind, name.trim() || undefined))
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="生成接入 Token"
      size="sm"
      closeOnBackdrop={false}
      footer={
        <>
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="primary" onClick={() => void create()} disabled={busy}>
            生成
          </button>
        </>
      }
    >
      <div className="schedule-form">
        <label>
          <span>客户端类型</span>
          <Select
            value={kind}
            onChange={(value) => setKind(typeof value === 'string' ? (value as WorkerClientKind) : 'generic')}
            options={WORKER_CLIENT_KINDS.map((item) => ({ value: item, label: WORKER_CLIENT_KIND_LABELS[item] }))}
          />
        </label>
        <label>
          <span>名称（可选）</span>
          <Input value={name} onChange={setName} placeholder={WORKER_CLIENT_KIND_LABELS[kind]} />
        </label>
        {error ? <div className="alert error">{error}</div> : null}
        <p className="muted">生成后 Token 只显示一次，请立即复制保存到客户端配置。</p>
      </div>
    </Modal>
  )
}

function TokenRevealModal({
  reveal,
  address,
  onClose,
  onCopy,
}: {
  reveal: TokenReveal
  address: string
  onClose: () => void
  onCopy: (text: string, label: string) => void
}): React.JSX.Element {
  const snippet = buildWorkerClientSnippet(reveal.client.kind, address, reveal.token)
  return (
    <Modal
      open
      onClose={onClose}
      title={`${reveal.client.name} 的接入信息`}
      size="md"
      closeOnBackdrop={false}
      footer={
        <button type="button" className="primary" onClick={onClose}>
          我已保存
        </button>
      }
    >
      <div className="schedule-form">
        <div className="alert">
          Token 只显示这一次，关闭后无法再次查看；丢失请重新生成。
        </div>
        <label>
          <span>Access Token</span>
          <div className="worker-token-row">
            <code className="worker-token">{reveal.token}</code>
            <button type="button" className="ghost" onClick={() => onCopy(reveal.token, 'Token')}>
              复制
            </button>
          </div>
        </label>
        <label>
          <span>配置片段（{WORKER_CLIENT_KIND_LABELS[reveal.client.kind]}）</span>
          <pre className="worker-snippet">{snippet}</pre>
          <button type="button" className="ghost" onClick={() => onCopy(snippet, '配置片段')}>
            复制配置
          </button>
        </label>
      </div>
    </Modal>
  )
}
