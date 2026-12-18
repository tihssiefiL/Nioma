import { useEffect, useRef, useState } from 'react'
import { useSetAtom } from 'jotai'
import {
  describePluginPermissions,
  type PluginConfigState,
  type PluginDetail,
  type PluginPermissionItem,
  type ProjectInfo,
} from '@nioma/protocol'
import { Drawer, Modal, RadioGroup, Select, Switch, confirm, notify } from '../../ui'
import {
  applyPluginSnapshotAtom,
  pluginsBridge,
  refreshPluginsAtom,
} from '../../atoms/plugin-atoms'
import { appViewAtom } from '../../atoms/app-view-atoms'
import { createSessionAtom, modeAtom } from '../../atoms/session-atoms'
import { draftsAtom } from '../../atoms/ui-atoms'
import { formatIpcError } from '../../lib/ipc-error'
import { persistDraft } from '../../lib/composer-drafts'
import { MarkdownPreview } from '../FilePreview'
import { PluginConfigForm } from './PluginConfigForm'
import {
  PLUGIN_SOURCE_LABEL,
  pluginStatusLabel,
} from './plugin-meta'

export type PluginDetailTab = 'intro' | 'capabilities' | 'config' | 'permissions' | 'scope'

const TABS: Array<{ id: PluginDetailTab; label: string }> = [
  { id: 'intro', label: '介绍' },
  { id: 'capabilities', label: '能力' },
  { id: 'config', label: '配置' },
  { id: 'permissions', label: '权限' },
  { id: 'scope', label: '生效范围' },
]

const PERMISSION_KIND: Record<PluginPermissionItem['kind'], string> = {
  read: '读取',
  write: '写入',
  network: '网络',
}

export interface PluginDetailDrawerProps {
  /** 要展示的插件 id；null 表示关闭。 */
  pluginId: string | null
  /** 打开时默认选中的页签（例如卡片上的「配置」）。 */
  initialTab?: PluginDetailTab
  onClose: () => void
  /** 复制为自定义插件成功后通知宿主（插件中心可刷新「项目里发现的插件」）。 */
  onCloned?: () => void
}

/**
 * 插件详情右侧抽屉：介绍（README）/能力/配置/权限/生效范围，以及启停、导出、
 * 卸载操作。配置按 `configuration.properties` 自动渲染；项目覆盖走
 * `setProjectEnabled(projectId, pluginId, true|false|null)`。
 */
export function PluginDetailDrawer({
  pluginId,
  initialTab,
  onClose,
  onCloned,
}: PluginDetailDrawerProps): React.JSX.Element {
  const applySnapshot = useSetAtom(applyPluginSnapshotAtom)
  const refreshPlugins = useSetAtom(refreshPluginsAtom)
  const setView = useSetAtom(appViewAtom)
  const setMode = useSetAtom(modeAtom)
  const createAgentSession = useSetAtom(createSessionAtom)
  const setDrafts = useSetAtom(draftsAtom)
  const [detail, setDetail] = useState<PluginDetail | null>(null)
  const [config, setConfig] = useState<PluginConfigState | null>(null)
  const [configError, setConfigError] = useState('')
  const [tab, setTab] = useState<PluginDetailTab>(initialTab ?? 'intro')
  const [projects, setProjects] = useState<ProjectInfo[]>([])
  const [projectsLoaded, setProjectsLoaded] = useState(false)
  const [scopeMode, setScopeMode] = useState<'all' | 'projects'>('all')
  const [enableBusy, setEnableBusy] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  const [uninstallBusy, setUninstallBusy] = useState(false)
  const [scopeBusy, setScopeBusy] = useState<string | null>(null)
  const [cloneOpen, setCloneOpen] = useState(false)
  const [cloneProjectId, setCloneProjectId] = useState('')
  const [cloneBusy, setCloneBusy] = useState(false)
  const [trialName, setTrialName] = useState<string | null>(null)

  // onClose 常是内联函数：放进依赖会让父级每次重渲染都重拉详情。
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const initialTabRef = useRef(initialTab)
  initialTabRef.current = initialTab

  useEffect(() => {
    if (!pluginId) return
    let cancelled = false
    setDetail(null)
    setConfig(null)
    setConfigError('')
    setTab(initialTabRef.current ?? 'intro')
    setScopeMode('all')
    setEnableBusy(false)
    setExportBusy(false)
    setUninstallBusy(false)
    setScopeBusy(null)
    setCloneOpen(false)
    setCloneProjectId('')
    setCloneBusy(false)
    setTrialName(null)
    void (async () => {
      try {
        const data = await pluginsBridge().get(pluginId)
        if (cancelled) return
        setDetail(data)
        setScopeMode(Object.keys(data.info.projectOverrides).length > 0 ? 'projects' : 'all')
        if (!data.info.manifest.configuration) return
        try {
          const state = await pluginsBridge().getConfig(pluginId)
          if (!cancelled) setConfig(state)
        } catch (cause) {
          if (!cancelled) setConfigError(formatIpcError(cause, '读取插件配置失败'))
        }
      } catch (cause) {
        if (cancelled) return
        notify.error({ title: '读取插件详情失败', description: formatIpcError(cause) })
        onCloseRef.current()
      }
    })()
    window.nioma.projects
      .list()
      .then((items) => {
        if (cancelled) return
        setProjects(items)
        setProjectsLoaded(true)
      })
      .catch(() => {
        if (!cancelled) setProjectsLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [pluginId])

  async function reloadDetail(id: string): Promise<void> {
    try {
      const data = await pluginsBridge().get(id)
      setDetail((current) => (current && current.info.manifest.id === id ? data : current))
    } catch {
      // 详情重载失败保留当前画面；下次打开会重新读取。
    }
  }

  function handleConfigSaved(next: PluginConfigState): void {
    setConfig(next)
    setConfigError('')
    if (pluginId) void reloadDetail(pluginId)
    void refreshPlugins().catch(() => undefined)
  }

  async function toggleEnabled(): Promise<void> {
    if (!detail || enableBusy) return
    const info = detail.info
    const id = info.manifest.id
    const nextEnabled = !info.enabled
    setEnableBusy(true)
    try {
      const snapshot = nextEnabled
        ? await pluginsBridge().enable(id)
        : await pluginsBridge().disable(id)
      applySnapshot(snapshot)
      setDetail((current) => {
        if (!current || current.info.manifest.id !== id) return current
        const updated = snapshot.plugins.find((item) => item.manifest.id === id)
        return updated ? { ...current, info: updated } : current
      })
    } catch (cause) {
      notify.error({
        title: nextEnabled ? '启用插件失败' : '停用插件失败',
        description: formatIpcError(cause),
      })
    } finally {
      setEnableBusy(false)
    }
  }

  async function exportPlugin(): Promise<void> {
    if (!detail || exportBusy) return
    const info = detail.info
    setExportBusy(true)
    try {
      const result = await pluginsBridge().exportPlugin(info.manifest.id)
      // 取消保存对话框是正常选择：静默结束，不报错也不弹成功。
      if (result.saved) {
        notify.success({
          title: `已导出插件 ${info.manifest.name}`,
          ...(result.path ? { description: `保存到 ${result.path}` } : {}),
        })
      }
    } catch (cause) {
      notify.error({ title: '导出插件失败', description: formatIpcError(cause) })
    } finally {
      setExportBusy(false)
    }
  }

  /**
   * 「在对话中试用」：新建一个 Agent 会话并把 `/<command> ` 写进输入框草稿
   * （不自动发送，留给用户补参数），然后切回对话；命中快捷指令即走该插件的
   * 指令模板，算一次真实试运行。
   */
  async function trialCommand(name: string): Promise<void> {
    if (trialName) return
    setTrialName(name)
    try {
      setMode('agent')
      const session = await createAgentSession()
      if (session) {
        const text = `/${name} `
        setDrafts((previous) => ({ ...previous, [session.id]: text }))
        persistDraft(session.id, text)
      }
      setView('chat')
    } finally {
      setTrialName(null)
    }
  }

  async function cloneToProject(): Promise<void> {
    if (!detail || cloneBusy) return
    if (!cloneProjectId) {
      notify.warn({ title: '请选择目标项目' })
      return
    }
    const info = detail.info
    setCloneBusy(true)
    try {
      const result = await pluginsBridge().cloneToProject({
        id: info.manifest.id,
        projectId: cloneProjectId,
      })
      notify.success({
        title: `已复制为本地插件 ${result.id}`,
        description: `复制到 ${result.relativePath}；可在对话中让 Agent 修改，再回插件中心「导入」安装。`,
      })
      setCloneOpen(false)
      onCloned?.()
    } catch (cause) {
      notify.error({ title: '复制插件失败', description: formatIpcError(cause) })
    } finally {
      setCloneBusy(false)
    }
  }

  async function uninstall(): Promise<void> {
    if (!detail || uninstallBusy) return
    const info = detail.info
    const readonly = detail.readonly || info.source === 'builtin'
    if (readonly) return
    const ok = await confirm({
      title: `卸载插件 ${info.manifest.name}`,
      content: '将删除插件文件、配置与已保存的凭据，并清理会话中的插件指定。此操作不可撤销。',
      tone: 'danger',
      okText: '卸载',
    })
    if (!ok) return
    setUninstallBusy(true)
    try {
      const snapshot = await pluginsBridge().uninstall(info.manifest.id)
      applySnapshot(snapshot)
      notify.success({ title: `已卸载插件 ${info.manifest.name}` })
      onCloseRef.current()
    } catch (cause) {
      notify.error({ title: '卸载插件失败', description: formatIpcError(cause) })
    } finally {
      setUninstallBusy(false)
    }
  }

  async function setProject(projectId: string, enabled: boolean | null): Promise<void> {
    if (!detail || scopeBusy !== null) return
    const id = detail.info.manifest.id
    setScopeBusy(projectId)
    try {
      const snapshot = await pluginsBridge().setProjectEnabled(projectId, id, enabled)
      applySnapshot(snapshot)
      setDetail((current) => {
        if (!current || current.info.manifest.id !== id) return current
        const updated = snapshot.plugins.find((item) => item.manifest.id === id)
        return updated ? { ...current, info: updated } : current
      })
    } catch (cause) {
      notify.error({ title: '设置项目生效范围失败', description: formatIpcError(cause) })
    } finally {
      setScopeBusy(null)
    }
  }

  // 关闭动画期间保留上一条内容；切到另一个插件时立即把旧内容视为无效。
  const shownDetail =
    pluginId === null ? detail : detail && detail.info.manifest.id === pluginId ? detail : null
  const info = shownDetail?.info ?? null
  const manifest = info?.manifest ?? null
  const readonly = shownDetail ? shownDetail.readonly || info?.source === 'builtin' : false

  return (
    <>
    <Drawer
      open={pluginId !== null}
      onClose={onClose}
      title={manifest ? manifest.name : '插件详情'}
      description={
        info
          ? [
              `v${info.activeVersion}`,
              PLUGIN_SOURCE_LABEL[info.source],
              manifest?.author?.name,
            ]
              .filter(Boolean)
              .join(' · ')
          : undefined
      }
      size="min(720px, 94vw)"
      aria-label="插件详情"
    >
      {shownDetail && info && manifest ? (
        <div className="plugin-detail">
          <div className="plugin-detail-head">
            <div className="plugin-detail-badges">
              <span className={`plugin-status plugin-status-${info.status}`}>
                {pluginStatusLabel(info.status)}
              </span>
              <span className={`plugin-badge plugin-source-${info.source}`}>
                {PLUGIN_SOURCE_LABEL[info.source]}
              </span>
              {readonly ? <span className="plugin-badge plugin-badge-readonly">只读</span> : null}
              {info.missingConfig.length > 0 ? (
                <span className="plugin-badge plugin-badge-missing">
                  缺 {info.missingConfig.length} 项配置
                </span>
              ) : null}
            </div>

            {info.problem ? (
              <div className="alert error plugin-detail-problem" role="alert">
                {info.problem}
              </div>
            ) : null}

            <div className="plugin-detail-actions">
              <Switch
                checked={info.enabled}
                disabled={enableBusy}
                onChange={() => void toggleEnabled()}
                aria-label={`启用插件 ${manifest.name}`}
              >
                {info.enabled ? '已启用' : '已禁用'}
              </Switch>
              <button type="button" className="ghost" onClick={() => setTab('config')}>
                配置
              </button>
              <button
                type="button"
                className="ghost"
                disabled={exportBusy}
                onClick={() => void exportPlugin()}
              >
                {exportBusy ? '导出中…' : '导出插件'}
              </button>
              <button
                type="button"
                className="ghost"
                disabled={cloneBusy}
                onClick={() => setCloneOpen(true)}
              >
                复制为自定义插件
              </button>
              {readonly ? (
                <span className="muted plugin-readonly-note">内置插件只读，不可卸载</span>
              ) : (
                <button
                  type="button"
                  className="ghost danger"
                  disabled={uninstallBusy}
                  onClick={() => void uninstall()}
                >
                  {uninstallBusy ? '卸载中…' : '卸载'}
                </button>
              )}
            </div>
          </div>

          <div className="plugin-detail-tabs" role="group" aria-label="插件详情分区">
            {TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`plugin-tab${tab === item.id ? ' active' : ''}`}
                aria-pressed={tab === item.id}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {tab === 'intro' ? (
            <div className="plugin-detail-panel">
              <dl className="plugin-detail-meta">
                <dt>ID</dt>
                <dd className="mono">{manifest.id}</dd>
                <dt>版本</dt>
                <dd>
                  {info.activeVersion}
                  {info.installedVersions.length > 1
                    ? `（已安装：${info.installedVersions.join('、')}）`
                    : ''}
                </dd>
                <dt>来源</dt>
                <dd>
                  {PLUGIN_SOURCE_LABEL[info.source]}
                  {readonly ? ' · 只读' : ''}
                </dd>
                {manifest.author ? (
                  <>
                    <dt>作者</dt>
                    <dd>
                      {manifest.author.name}
                      {manifest.author.url ? ` · ${manifest.author.url}` : ''}
                    </dd>
                  </>
                ) : null}
                {manifest.license ? (
                  <>
                    <dt>许可</dt>
                    <dd>{manifest.license}</dd>
                  </>
                ) : null}
                {manifest.category ? (
                  <>
                    <dt>分类</dt>
                    <dd>{manifest.category}</dd>
                  </>
                ) : null}
                {manifest.keywords && manifest.keywords.length > 0 ? (
                  <>
                    <dt>关键词</dt>
                    <dd>{manifest.keywords.join('、')}</dd>
                  </>
                ) : null}
              </dl>
              {shownDetail.readme.trim() ? (
                <div className="plugin-detail-readme">
                  <MarkdownPreview content={shownDetail.readme} name="README.md" />
                </div>
              ) : (
                <p className="muted">该插件没有提供说明文档（README.md）。</p>
              )}
            </div>
          ) : null}

          {tab === 'capabilities' ? (
            <div className="plugin-detail-panel">
              <section className="plugin-cap-section">
                <h3 className="plugin-section-title">
                  技能（{info.capabilities.skills.length}）
                </h3>
                {info.capabilities.skills.length === 0 ? (
                  <p className="muted">未声明技能。</p>
                ) : (
                  <ul className="plugin-cap-list">
                    {info.capabilities.skills.map((skill) => (
                      <li key={skill.namespaced} className="plugin-cap-item">
                        <span className="plugin-cap-name">
                          {skill.name}
                          <code className="plugin-cap-namespace">{skill.namespaced}</code>
                        </span>
                        <span className="plugin-cap-desc">
                          {skill.description || '（无描述）'}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="plugin-cap-section">
                <h3 className="plugin-section-title">
                  快捷指令（{info.capabilities.commands.length}）
                </h3>
                {info.capabilities.commands.length === 0 ? (
                  <p className="muted">未声明快捷指令。</p>
                ) : (
                  <ul className="plugin-cap-list">
                    {info.capabilities.commands.map((command) => (
                      <li key={command.name} className="plugin-cap-item">
                        <div className="plugin-cap-item-head">
                          <span className="plugin-cap-name">
                            <code className="plugin-cap-namespace">/{command.name}</code>{' '}
                            {command.title}
                          </span>
                          <button
                            type="button"
                            className="ghost"
                            disabled={trialName !== null}
                            onClick={() => void trialCommand(command.name)}
                          >
                            {trialName === command.name ? '准备中…' : '在对话中试用'}
                          </button>
                        </div>
                        {command.description ? (
                          <span className="plugin-cap-desc">{command.description}</span>
                        ) : null}
                        <span className="plugin-cap-meta">入口：{command.entry}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="plugin-cap-section">
                <h3 className="plugin-section-title">
                  MCP 服务（{info.capabilities.mcpServers.length}）
                </h3>
                {info.capabilities.mcpServers.length === 0 ? (
                  <p className="muted">未声明 MCP 服务。</p>
                ) : (
                  <ul className="plugin-cap-list">
                    {info.capabilities.mcpServers.map((server) => (
                      <li key={server.name} className="plugin-cap-item">
                        <span className="plugin-cap-name">
                          {server.name}
                          <span className="plugin-cap-transport">{server.transport}</span>
                        </span>
                        {server.description ? (
                          <span className="plugin-cap-desc">{server.description}</span>
                        ) : null}
                        <code className="plugin-cap-meta">{server.summary}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          ) : null}

          {tab === 'config' ? (
            <div className="plugin-detail-panel">
              {!manifest.configuration ? (
                <p className="muted">该插件没有可配置项。</p>
              ) : configError ? (
                <div className="alert error plugin-detail-config-error" role="alert">
                  读取配置失败：{configError}
                </div>
              ) : !config ? (
                <p className="muted">加载中…</p>
              ) : (
                <PluginConfigForm
                  key={manifest.id}
                  pluginId={manifest.id}
                  configuration={manifest.configuration}
                  state={config}
                  onSaved={handleConfigSaved}
                />
              )}
            </div>
          ) : null}

          {tab === 'permissions' ? (
            <div className="plugin-detail-panel">
              {describePluginPermissions(manifest.permissions).length === 0 ? (
                <p className="muted">该插件未声明任何权限。</p>
              ) : (
                <ul className="plugin-permission-list">
                  {describePluginPermissions(manifest.permissions).map((item) => (
                    <li key={`${item.kind}:${item.label}`} className="plugin-permission-item">
                      <span className="plugin-permission-kind">{PERMISSION_KIND[item.kind]}</span>
                      <span>
                        {item.label}
                        {item.detail ? (
                          <span className="plugin-permission-detail"> · {item.detail}</span>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="muted plugin-permission-note">
                权限声明仅用于展示插件意图：首版不授予额外执行能力；项目文件读写仍受宿主授权约束。
              </p>
            </div>
          ) : null}

          {tab === 'scope' ? (
            <div className="plugin-detail-panel plugin-scope">
              <p className="muted plugin-scope-hint">
                会话输入区的「插件」选择只影响单个会话；这里管理项目级覆盖：覆盖优先于全局启用状态，未覆盖的项目跟随全局。
              </p>
              <RadioGroup
                aria-label="生效范围"
                value={scopeMode}
                onChange={(value) => setScopeMode(value === 'projects' ? 'projects' : 'all')}
                options={[
                  {
                    value: 'all',
                    label: '所有项目',
                    description: '跟随全局启用状态（不逐个设置项目）',
                  },
                  {
                    value: 'projects',
                    label: '指定项目',
                    description: '按项目单独覆盖启用或禁用',
                  },
                ]}
              />
              {scopeMode === 'all' ? (
                Object.keys(info.projectOverrides).length === 0 ? (
                  <p className="muted">当前没有项目级覆盖：所有项目跟随全局启用状态。</p>
                ) : (
                  <p className="muted">
                    有 {Object.keys(info.projectOverrides).length}{' '}
                    个项目设置了单独覆盖；切换到「指定项目」可查看或清除。
                  </p>
                )
              ) : !projectsLoaded ? (
                <p className="muted">正在读取项目…</p>
              ) : projects.length === 0 ? (
                <p className="muted">还没有项目。导入或创建项目后，可在这里设置项目级覆盖。</p>
              ) : (
                <ul className="plugin-scope-list" aria-label="项目生效范围">
                  {projects.map((project) => {
                    const override = info.projectOverrides[project.id]
                    const effective = override === undefined ? info.enabled : override
                    const stateText =
                      override === undefined
                        ? '跟随全局'
                        : override
                          ? '项目覆盖：启用'
                          : '项目覆盖：禁用'
                    const busy = scopeBusy !== null
                    return (
                      <li key={project.id} className="plugin-scope-row">
                        <div className="plugin-scope-info">
                          <span className="plugin-scope-name">{project.name}</span>
                          <span className="plugin-scope-state">{stateText}</span>
                        </div>
                        <div className="plugin-scope-controls">
                          <Switch
                            checked={effective}
                            disabled={busy}
                            onChange={(next) => void setProject(project.id, next)}
                            aria-label={`在项目 ${project.name} 中启用插件`}
                          />
                          {override !== undefined ? (
                            <button
                              type="button"
                              className="ghost"
                              disabled={busy}
                              onClick={() => void setProject(project.id, null)}
                            >
                              跟随全局
                            </button>
                          ) : null}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="muted">加载中…</p>
      )}
    </Drawer>
    <Modal
      open={cloneOpen}
      onClose={() => {
        if (!cloneBusy) setCloneOpen(false)
      }}
      title="复制为自定义插件"
      description="把插件内容复制到所选项目的 plugins/ 目录，生成一个新的本地插件副本（不含配置值与凭据）；可在对话里让 Agent 修改，再回插件中心「导入」。"
      size="sm"
      footer={
        <>
          <button
            type="button"
            className="ui-button ui-button-ghost"
            disabled={cloneBusy}
            onClick={() => setCloneOpen(false)}
          >
            取消
          </button>
          <button
            type="button"
            className="ui-button ui-button-primary"
            disabled={cloneBusy || !cloneProjectId}
            onClick={() => void cloneToProject()}
          >
            {cloneBusy ? '复制中…' : '复制'}
          </button>
        </>
      }
    >
      <div className="plugin-clone">
        <span className="plugin-config-label">目标项目</span>
        <Select
          size="sm"
          placeholder={projectsLoaded ? '选择项目' : '正在读取项目…'}
          value={cloneProjectId}
          onChange={(value) => setCloneProjectId(value)}
          options={projects.map((project) => ({ value: project.id, label: project.name }))}
          aria-label="复制到的目标项目"
          disabled={cloneBusy || !projectsLoaded}
          emptyText="还没有项目，请先在侧栏导入项目"
        />
        <p className="muted plugin-clone-hint">
          复制后的本地插件 id 形如 <code>local.&lt;slug&gt;</code>（与现有插件冲突时追加 -2），原插件不受影响；
          复制完成后它会出现在插件中心「项目里发现的插件」里。
        </p>
      </div>
    </Modal>
    </>
  )
}
