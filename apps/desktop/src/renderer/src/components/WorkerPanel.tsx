import { useEffect, useState } from 'react'
import { useAtomValue } from 'jotai'
import {
  WORKER_CAPABILITIES,
  WORKER_CAPABILITY_LABELS,
  WORKER_CLIENT_KINDS,
  WORKER_CLIENT_KIND_LABELS,
  WORKER_INTERACTION_POLICIES,
  buildWorkerAgentsSnippet,
  buildWorkerSkillTemplate,
  workerClientCapabilities,
  type WorkerSnippetTarget,
  type ChannelPublic,
  type WorkerClient,
  type WorkerClientKind,
  type WorkerConfig,
  type WorkerConfigSnapshot,
} from '@nioma/protocol'
import { projectsAtom } from '../atoms/project-atoms'
import { Button, CheckboxGroup, Input, Modal, Select, Switch, confirm, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { WorkerAccessPanel } from './WorkerAccessPanel'
import { WorkerAdminPanel } from './WorkerAdminPanel'
import { WorkerSetupGuide } from './WorkerSetupGuide'
import { WorkerTasksPanel } from './WorkerTasksPanel'

const APPROVAL_OPTIONS = [
  { value: 'manual', label: '人工审批（沿用现有审批弹层）' },
  { value: 'restricted_auto', label: '受限自动（推荐：授权内低风险自动，其余人工）' },
  { value: 'full_auto', label: '完全自动（不弹审批，授权边界仍生效）' },
]

const INTERACTION_OPTIONS = [
  { value: 'auto_skip', label: '自动跳过提问（兼容旧行为）' },
  { value: 'local', label: '本地用户处理（弹层等待回答）' },
  { value: 'controller', label: '交给已授权外部控制端' },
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
  const [target, setTarget] = useState<WorkerSnippetTarget>('codex')
  const [permissionClientId, setPermissionClientId] = useState<string | null>(null)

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
    const offChanged = window.nioma.worker.onChanged(() => void refresh(false))
    const offAccess = window.nioma.worker.onAccess((access) => {
      setSnapshot((current) => current && { ...current, ...access })
    })
    return () => {
      offChanged()
      offAccess()
    }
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

  function selectClientGuide(kind: WorkerClientKind): void {
    setTarget((current) => (kind === 'codex' && current === 'codex-cli' ? current : kind))
  }

  async function updatePermissions(
    clientId: string,
    patch: { permissions?: string[]; projectIds?: string[]; allowOrdinarySessions?: boolean },
  ): Promise<void> {
    try {
      await window.nioma.worker.setClientPermissions(clientId, patch)
      await refresh(false)
    } catch (cause) {
      notify.error({ title: '权限更新失败', description: formatIpcError(cause) })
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
        selectClientGuide(rotated.client.kind)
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

  const authorizedProjects = projects
    .filter((project) => draft.allowedProjectIds.includes(project.id))
    .map((project) => ({ id: project.id, name: project.name }))
  const skillContext = { address: snapshot.address, projects: authorizedProjects }
  const skillTemplate = buildWorkerSkillTemplate(skillContext)
  const agentsSnippet = buildWorkerAgentsSnippet(skillContext)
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
            <p className="muted">服务运行后，在客户端连接下方地址。可在接入日志中确认握手和工具发现结果。</p>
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
          <WorkerAccessPanel snapshot={snapshot} />
          <div className="worker-kv-row">
            <span className="worker-kv-label">服务地址</span>
            <span className="worker-kv-value">
              <code>{snapshot.address}</code>
              <Button variant="ghost" onClick={() => void copy(snapshot.address, '地址')}>
                复制
              </Button>
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">协议与能力</span>
            <span className="worker-kv-value muted">
              {snapshot.capabilitiesVersion ?? 'worker-v1'}
              {snapshot.version ? ` · 服务版本 ${snapshot.version}` : ''}
              {snapshot.toolCount !== undefined ? ` · 工具 ${snapshot.toolCount} 个` : ''}
              {' · MCP 2025-06-18'}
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
          <WorkerSetupGuide target={target} onChange={setTarget} address={snapshot.address} onCopy={copy} />
        </div>

        <div className="worker-subsection">
          <h3>调度 Skill</h3>
          <p className="muted">
            MCP 只提供能力，Skill 决定控制端怎么用：只走任务工具、不操作 Nioma 界面、
            「新建会话发消息」映射为 create_task、结束后验收与返工。装到控制端的技能目录
            （Codex 为 <code>~/.codex/skills/nioma-worker/SKILL.md</code>）。
          </p>
          <div className="worker-guide-bar">
            <Button onClick={() => void copy(skillTemplate, 'SKILL.md')}>复制 SKILL.md</Button>
            <Button variant="ghost" onClick={() => void copy(agentsSnippet, 'AGENTS.md 片段')}>
              复制 AGENTS.md 片段
            </Button>
          </div>
          <pre className="worker-snippet">{agentsSnippet}</pre>
          <p className="muted">
            没有技能目录支持的控制端（如部分 Cursor 版本）可以把上面的片段贴进项目规则，
            效果相同但少了工具清单与轮询流程。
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
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            生成 Token
          </Button>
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
                  <Button
                    variant="ghost"
                    onClick={() =>
                      setPermissionClientId((current) => (current === client.id ? null : client.id))
                    }
                  >
                    {permissionClientId === client.id ? '收起权限' : '权限配置'}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busyId === client.id}
                    onClick={() => void regenerate(client)}
                  >
                    重新生成
                  </Button>
                  <Button variant="danger" onClick={() => void revoke(client)}>
                    撤销授权
                  </Button>
                </div>
                {permissionClientId === client.id ? (
                  <div className="worker-client-permissions">
                    <div className="worker-field">
                      <span>客户端能力授权</span>
                      <CheckboxGroup
                        options={WORKER_CAPABILITIES.map((capability) => ({
                          value: capability,
                          label: WORKER_CAPABILITY_LABELS[capability],
                          description: capability,
                        }))}
                        value={workerClientCapabilities(client)}
                        onChange={(value) => void updatePermissions(client.id, { permissions: value })}
                      />
                    </div>
                    <div className="worker-field">
                      <span>限定可访问项目（不勾选表示跟随全局授权）</span>
                      <CheckboxGroup
                        options={projects.map((project) => ({
                          value: project.id,
                          label: project.name,
                          description: project.id,
                        }))}
                        value={client.projectIds ?? []}
                        onChange={(value) => void updatePermissions(client.id, { projectIds: value })}
                      />
                    </div>
                    <Switch
                      checked={client.allowOrdinarySessions === true}
                      onChange={(checked) =>
                        void updatePermissions(client.id, { allowOrdinarySessions: checked })
                      }
                      description="默认仅允许读取外部任务会话；开启后才能读取/接管普通用户会话"
                    >
                      允许访问普通用户会话
                    </Switch>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <WorkerTasksPanel />

      <WorkerAdminPanel />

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
          <label>
            <span>外部交互处理策略（提问 / 方案确认）</span>
            <Select
              value={draft.interactionPolicy}
              onChange={(value) =>
                patchDraft({
                  interactionPolicy:
                    typeof value === 'string' &&
                    (WORKER_INTERACTION_POLICIES as readonly string[]).includes(value)
                      ? (value as WorkerConfig['interactionPolicy'])
                      : 'auto_skip',
                })
              }
              options={INTERACTION_OPTIONS}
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
            <Switch
              checked={draft.allowDirectFileWrite}
              onChange={(checked) => patchDraft({ allowDirectFileWrite: checked })}
              description="P1-3 受控文件工具（写/改/移动/删除）；默认关闭"
            >
              允许直接文件工具
            </Switch>
            <Switch
              checked={draft.allowDirectCommands}
              onChange={(checked) => patchDraft({ allowDirectCommands: checked })}
              description="P1-3 受控命令执行（受风险评估与本地审批约束）；默认关闭"
            >
              允许直接命令执行
            </Switch>
          </div>
          <div className="worker-save-row">
            <Button
              variant="primary"
              disabled={saving}
              onClick={() => void saveConfig(draft, '配置已保存')}
            >
              保存配置
            </Button>
          </div>
        </div>
      </section>

      {createOpen ? (
        <CreateClientModal
          initialKind={target === 'codex-cli' ? 'codex' : target}
          onClose={() => setCreateOpen(false)}
          onCreated={(reveal) => {
            selectClientGuide(reveal.client.kind)
            setTokenReveal(reveal)
            setCreateOpen(false)
            void refresh(false)
          }}
        />
      ) : null}

      {tokenReveal ? (
        <TokenRevealModal
          reveal={tokenReveal}
          target={target}
          onChange={setTarget}
          address={snapshot.address}
          onClose={() => setTokenReveal(null)}
          onCopy={(text, label) => void copy(text, label)}
        />
      ) : null}
    </>
  )
}

function CreateClientModal({
  initialKind,
  onClose,
  onCreated,
}: {
  initialKind: WorkerClientKind
  onClose: () => void
  onCreated: (reveal: TokenReveal) => void
}): React.JSX.Element {
  const [kind, setKind] = useState<WorkerClientKind>(initialKind)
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
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void create()} disabled={busy}>
            生成
          </Button>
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
  target,
  onChange,
  reveal,
  address,
  onClose,
  onCopy,
}: {
  target: WorkerSnippetTarget
  onChange: (target: WorkerSnippetTarget) => void
  reveal: TokenReveal
  address: string
  onClose: () => void
  onCopy: (text: string, label: string) => void
}): React.JSX.Element {
  return (
    <Modal
      open
      onClose={onClose}
      title={`${reveal.client.name} 的接入信息`}
      size="md"
      closeOnBackdrop={false}
      footer={
        <Button variant="primary" onClick={onClose}>
          我已保存
        </Button>
      }
    >
      <div className="schedule-form">
        <div className="alert">
          Token 只显示这一次，关闭后无法再次查看；丢失请重新生成。
        </div>
        <div className="worker-field">
          <span>Access Token</span>
          <div className="worker-token-row">
            <code className="worker-token">{reveal.token}</code>
            <Button variant="ghost" onClick={() => onCopy(reveal.token, 'Token')}>
              复制
            </Button>
          </div>
        </div>
        <WorkerSetupGuide
          target={target}
          onChange={onChange}
          address={address}
          token={reveal.token}
          onCopy={onCopy}
        />
      </div>
    </Modal>
  )
}
