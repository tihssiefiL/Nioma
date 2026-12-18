import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type {
  PluginDiscoveredSource,
  PluginImportPreview,
  PluginInfo,
  PluginSnapshot,
  ProjectInfo,
} from '@nioma/protocol'
import { Button, Input, Upload, notify } from '../../ui'
import {
  applyPluginSnapshotAtom,
  pluginSnapshotAtom,
  pluginsBridge,
  refreshPluginsAtom,
} from '../../atoms/plugin-atoms'
import { formatIpcError } from '../../lib/ipc-error'
import { appViewAtom } from '../../atoms/app-view-atoms'
import { createSessionAtom, modeAtom } from '../../atoms/session-atoms'
import { draftsAtom } from '../../atoms/ui-atoms'
import { persistDraft } from '../../lib/composer-drafts'
import { PluginCard } from './PluginCard'
import { PluginDetailDrawer, type PluginDetailTab } from './PluginDetailDrawer'
import { PluginImportModal } from './PluginImportModal'

type PluginFilter = 'all' | 'installed' | 'builtin' | 'mine'

/**
 * 「创建插件」入口的起步提示词：用户补全需求描述后发送，由内置的
 * plugin-creator 技能完成插件生成与自检；不自动发送，留给用户改。
 */
const CREATE_PLUGIN_PROMPT = [
  '帮我创建一个 Nioma 插件。',
  '',
  '需求描述（请替换下面这段）：',
  '- 解决什么问题：',
  '- 怎么触发：技能，还是 /命令（用户会传什么参数）',
  '- 需要哪些配置项（可选）',
  '- 是否需要读写项目文件、访问外部网络',
  '',
  '请加载 `com.nioma.plugin-creator/plugin-authoring` 技能，按插件协议 v1 把上面的需求做成插件：在当前项目的 `plugins/<slug>/` 生成 plugin.json、README.md、技能与快捷指令，自检后告诉我文件清单和导入方式。',
].join('\n')

const FILTERS: Array<{ id: PluginFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'installed', label: '已安装' },
  { id: 'builtin', label: '内置插件' },
  { id: 'mine', label: '我的插件' },
]

function matchesFilter(plugin: PluginInfo, filter: PluginFilter): boolean {
  switch (filter) {
    case 'installed':
      return plugin.source !== 'builtin'
    case 'builtin':
      return plugin.source === 'builtin'
    case 'mine':
      return plugin.source === 'local'
    default:
      return true
  }
}

export interface PluginCenterProps {
  /** 返回对话（关闭插件中心）。 */
  onClose: () => void
}

/**
 * 插件中心整页：安装/启停/配置/权限/生效范围的统一入口。
 *
 * 导入是「校验预览 → 确认安装」两步：文件或目录先走 previewImport 只读
 * 校验，用户在预览弹层确认后才调用 install 落盘；取消不会写任何文件。
 */
export function PluginCenter({ onClose }: PluginCenterProps): React.JSX.Element {
  const snapshotState = useAtomValue(pluginSnapshotAtom)
  const applySnapshot = useSetAtom(applyPluginSnapshotAtom)
  const refreshPlugins = useSetAtom(refreshPluginsAtom)
  const { snapshot, loaded } = snapshotState
  const [projects, setProjects] = useState<ProjectInfo[]>([])
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<PluginFilter>('all')
  const [preview, setPreview] = useState<PluginImportPreview | null>(null)
  const [detail, setDetail] = useState<{ id: string; tab?: PluginDetailTab } | null>(null)
  const [importing, setImporting] = useState(false)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [loadError, setLoadError] = useState('')
  const [creating, setCreating] = useState(false)
  const [discovered, setDiscovered] = useState<PluginDiscoveredSource[]>([])
  const setView = useSetAtom(appViewAtom)
  const setMode = useSetAtom(modeAtom)
  const createAgentSession = useSetAtom(createSessionAtom)
  const setDrafts = useSetAtom(draftsAtom)

  /**
   * 「创建插件」：新建一个 Agent 会话，把起步提示词写进输入框草稿（不自动发送），
   * 然后切回对话让用户补全需求。没有可用项目时 createSessionAtom 会给出提示，
   * 同样切回对话让提示可见。
   */
  async function startCreatePlugin(): Promise<void> {
    if (creating) return
    setCreating(true)
    try {
      setMode('agent')
      const session = await createAgentSession()
      if (session) {
        setDrafts((previous) => ({ ...previous, [session.id]: CREATE_PLUGIN_PROMPT }))
        persistDraft(session.id, CREATE_PLUGIN_PROMPT)
      }
      setView('chat')
    } finally {
      setCreating(false)
    }
  }

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setLoadError('')
      await refreshPlugins()
    } catch (cause) {
      setLoadError(formatIpcError(cause, '读取插件列表失败'))
    }
    // 项目里发现的插件目录：发现失败不影响插件列表本身。
    try {
      setDiscovered(await pluginsBridge().discover())
    } catch {
      setDiscovered([])
    }
  }, [refreshPlugins])

  useEffect(() => {
    void refresh()
    void window.nioma.projects
      .list()
      .then(setProjects)
      .catch(() => undefined)
  }, [refresh])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return snapshot.plugins.filter((plugin) => {
      if (!matchesFilter(plugin, filter)) return false
      if (!needle) return true
      const manifest = plugin.manifest
      return [
        manifest.name,
        manifest.description,
        manifest.id,
        manifest.author?.name ?? '',
        manifest.category ?? '',
        ...(manifest.keywords ?? []),
      ].some((text) => text.toLowerCase().includes(needle))
    })
  }, [snapshot.plugins, filter, query])

  // 项目里发现的候选插件：搜索时跟随关键词过滤；「内置插件」页签下不展示。
  const visibleDiscovered = useMemo(() => {
    if (filter === 'builtin') return []
    const needle = query.trim().toLowerCase()
    return discovered.filter(
      (item) =>
        !needle ||
        [
          item.manifest.name,
          item.manifest.description,
          item.manifest.id,
          item.projectName,
          item.relativePath,
        ].some((text) => text.toLowerCase().includes(needle)),
    )
  }, [discovered, filter, query])

  const counts = useMemo(() => {
    const result: Record<PluginFilter, number> = {
      all: snapshot.plugins.length,
      installed: 0,
      builtin: 0,
      mine: 0,
    }
    for (const filterId of ['installed', 'builtin', 'mine'] as const) {
      result[filterId] = snapshot.plugins.filter((plugin) =>
        matchesFilter(plugin, filterId),
      ).length
    }
    return result
  }, [snapshot.plugins])

  async function previewPath(path: string): Promise<void> {
    try {
      const result = await pluginsBridge().previewImport(path)
      setPreview(result)
    } catch (cause) {
      notify.error({ title: '插件校验失败', description: formatIpcError(cause) })
    }
  }

  function handleFiles(files: File[]): void {
    const file = files[0]
    if (!file || importing) return
    const path = window.nioma.files.getPathForFile(file)
    if (!path) {
      notify.error({
        title: '无法读取文件路径',
        description: '请重试，或把文件放到本地磁盘后再选择。',
      })
      return
    }
    setImporting(true)
    void previewPath(path).finally(() => setImporting(false))
  }

  async function pickDirectory(): Promise<void> {
    if (importing) return
    setImporting(true)
    try {
      const path = await pluginsBridge().pickDirectory()
      // 取消目录选择是正常操作：不提示、不落盘。
      if (path) await previewPath(path)
    } catch (cause) {
      notify.error({ title: '选择本地目录失败', description: formatIpcError(cause) })
    } finally {
      setImporting(false)
    }
  }

  function handleInstalled(next: PluginSnapshot): void {
    applySnapshot(next)
    setPreview(null)
  }

  async function togglePlugin(plugin: PluginInfo, enabled: boolean): Promise<void> {
    if (togglingId) return
    setTogglingId(plugin.manifest.id)
    try {
      const next = enabled
        ? await pluginsBridge().enable(plugin.manifest.id)
        : await pluginsBridge().disable(plugin.manifest.id)
      applySnapshot(next)
    } catch (cause) {
      notify.error({
        title: enabled ? '启用插件失败' : '停用插件失败',
        description: formatIpcError(cause),
      })
    } finally {
      setTogglingId(null)
    }
  }

  function openDetail(plugin: PluginInfo, tab?: PluginDetailTab): void {
    setDetail(tab ? { id: plugin.manifest.id, tab } : { id: plugin.manifest.id })
  }

  const failedInitialLoad = !loaded && loadError !== ''

  return (
    <div className="settings-page plugin-center-page">
      <aside className="settings-nav plugin-center-nav">
        <div className="titlebar-drag" aria-hidden="true" />
        <Button variant="ghost" className="ghost settings-back" onClick={onClose}>
          <span className="back-arrow">←</span> 返回对话
        </Button>
        <h1>插件</h1>
        <p className="muted plugin-center-nav-note">
          插件把技能、快捷指令、配置模板与受控 MCP 服务打包分发。全局启用后可做项目覆盖，
          也能在单个会话中指定；Chat 模式不加载插件能力。
        </p>
      </aside>

      <div className="settings-main">
        <header className="settings-content-header">
          <span className="settings-content-title">插件中心</span>
        </header>

        <div className="settings-content plugin-center-content">
          <header className="plugin-center-head">
            <div>
              <h2>插件中心</h2>
              <p className="muted">
                导入 `.nioma-plugin` / `.zip` 文件或本地插件目录，查看能力与权限声明，
                按需配置并控制生效范围。「创建插件」会打开一个新对话，由内置 plugin-creator
                技能按你的描述生成插件目录，再回来导入本地目录；也可以在对话里直接用
                <code>/create-plugin</code> 指令。
              </p>
            </div>
            <div className="plugin-center-actions">
              <button
                type="button"
                className="primary"
                disabled={creating}
                onClick={() => void startCreatePlugin()}
              >
                {creating ? '创建中…' : '创建插件'}
              </button>
              <Upload
                accept=".nioma-plugin,.zip"
                disabled={importing}
                onFiles={handleFiles}
              >
                {importing ? '校验中…' : '导入插件'}
              </Upload>
              <button
                type="button"
                className="ghost"
                disabled={importing}
                onClick={() => void pickDirectory()}
              >
                导入本地目录
              </button>
              <button
                type="button"
                className="ghost"
                disabled={importing}
                onClick={() => void refresh()}
              >
                刷新
              </button>
            </div>
          </header>

          <div className="plugin-center-body">
            {loadError && loaded ? (
              <div className="alert error plugin-center-errors" role="alert">
                刷新插件列表失败：{loadError}
                <button
                  type="button"
                  className="ghost"
                  onClick={() => void refresh()}
                >
                  重试
                </button>
              </div>
            ) : null}

            {snapshot.errors.length > 0 ? (
              <div className="alert warn plugin-center-errors" role="status">
                <strong>读取插件注册表时发现问题</strong>
                <ul>
                  {snapshot.errors.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {visibleDiscovered.length > 0 ? (
              <section className="plugin-discovered" aria-label="项目里发现的插件">
                <h3>项目里发现的插件</h3>
                <p className="muted">
                  在项目的 <code>plugins/</code> 目录里找到的插件；点「导入」先校验预览，确认后再安装。
                </p>
                <ul className="plugin-discovered-list">
                  {visibleDiscovered.map((item) => (
                    <li key={item.path} className="plugin-discovered-item">
                      <div className="plugin-discovered-text">
                        <strong>{item.manifest.name}</strong>
                        <span className="muted">
                          {item.manifest.version ? `v${item.manifest.version} · ` : ''}
                          {item.manifest.id}
                        </span>
                        <span className="muted">
                          {item.projectName} · {item.relativePath}
                        </span>
                        {item.problem ? (
                          <span className="plugin-discovered-problem" role="status">
                            校验失败：{item.problem}
                          </span>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        className="ghost"
                        disabled={importing || Boolean(item.problem)}
                        onClick={() => void previewPath(item.path)}
                      >
                        导入
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <div className="plugin-toolbar">
              <Input
                type="search"
                size="sm"
                placeholder="搜索名称、描述、作者或关键词"
                value={query}
                onChange={setQuery}
                aria-label="搜索插件"
              />
              <div className="plugin-tabs" role="group" aria-label="筛选插件">
                {FILTERS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`plugin-tab${filter === item.id ? ' active' : ''}`}
                    aria-pressed={filter === item.id}
                    onClick={() => setFilter(item.id)}
                  >
                    {item.label}
                    <span className="plugin-tab-count" aria-hidden="true">
                      {counts[item.id]}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {!loaded ? (
              failedInitialLoad ? (
                <div className="plugin-empty plugin-empty-error" role="alert">
                  <p>读取插件列表失败：{loadError}</p>
                  <button type="button" className="ghost" onClick={() => void refresh()}>
                    重试
                  </button>
                </div>
              ) : (
                <p className="muted plugin-center-loading">正在读取插件…</p>
              )
            ) : snapshot.plugins.length === 0 ? (
              <div className="plugin-empty">
                <p>还没有可用的插件。</p>
                <p className="muted">
                  点「导入插件」选择 .nioma-plugin 或 .zip 文件，或「导入本地目录」载入插件开发目录；
                  也可以让 Agent 用 /create-plugin 指令生成插件。
                </p>
              </div>
            ) : filtered.length === 0 ? (
              <div className="plugin-empty">
                <p>没有匹配的插件。</p>
                <p className="muted">换个关键词，或切换到其他筛选。</p>
              </div>
            ) : (
              <ul className="plugin-grid" aria-label="插件列表">
                {filtered.map((plugin) => (
                  <li key={plugin.manifest.id}>
                    <PluginCard
                      plugin={plugin}
                      busy={togglingId === plugin.manifest.id}
                      onOpen={(item) => openDetail(item)}
                      onConfigure={(item) => openDetail(item, 'config')}
                      onToggle={(item, enabled) => void togglePlugin(item, enabled)}
                    />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      <PluginImportModal
        preview={preview}
        projects={projects}
        onClose={() => setPreview(null)}
        onInstalled={handleInstalled}
      />
      <PluginDetailDrawer
        pluginId={detail?.id ?? null}
        initialTab={detail?.tab}
        onClose={() => setDetail(null)}
        onCloned={() => void refresh()}
      />
    </div>
  )
}
