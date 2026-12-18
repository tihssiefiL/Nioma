import { useEffect, useState } from 'react'
import {
  describePluginPermissions,
  type PluginPermissions,
  type PluginImportConflict,
  type PluginImportPreview,
  type PluginSnapshot,
  type ProjectInfo,
} from '@nioma/protocol'
import { Modal, Select, Switch, notify } from '../../ui'
import { pluginsBridge } from '../../atoms/plugin-atoms'
import { formatIpcError } from '../../lib/ipc-error'
import { formatPluginBytes } from './plugin-meta'

export interface PluginImportModalProps {
  /** 校验后的导入预览；null 关闭对话框（不落盘）。 */
  preview: PluginImportPreview | null
  projects: ProjectInfo[]
  onClose: () => void
  /** 安装成功后回传宿主快照；由插件中心写回共享 atom 并关闭弹层。 */
  onInstalled: (snapshot: PluginSnapshot) => void
}

interface ConflictInfo {
  tone: 'warn' | 'error'
  text: string
}

interface PermissionEntry {
  key: string
  text: string
}

function permissionEntries(permissions: PluginPermissions | undefined): PermissionEntry[] {
  return describePluginPermissions(permissions).map((item) => ({
    key: `${item.kind}|${item.label}|${item.detail ?? ''}`,
    text: item.detail ? `${item.label}（${item.detail}）` : item.label,
  }))
}

/** 与已安装版本相比新增 / 移除的权限；没有历史版本或没有变化时返回 null。 */
function diffPermissions(
  previous: PluginPermissions | undefined,
  next: PluginPermissions | undefined,
): { added: string[]; removed: string[] } | null {
  if (previous === undefined) return null
  const before = permissionEntries(previous)
  const after = permissionEntries(next)
  const beforeKeys = new Set(before.map((entry) => entry.key))
  const afterKeys = new Set(after.map((entry) => entry.key))
  const added = after.filter((entry) => !beforeKeys.has(entry.key)).map((entry) => entry.text)
  const removed = before.filter((entry) => !afterKeys.has(entry.key)).map((entry) => entry.text)
  return added.length > 0 || removed.length > 0 ? { added, removed } : null
}

function conflictInfo(preview: PluginImportPreview): ConflictInfo | null {
  const { conflict, manifest, installedVersion } = preview
  const current = installedVersion ? `v${installedVersion}` : '当前版本'
  switch (conflict as PluginImportConflict) {
    case 'upgrade':
      return {
        tone: 'warn',
        text: `已安装 ${current}：确认后将升级到 v${manifest.version}（旧版本保留在磁盘，可切换回去）。`,
      }
    case 'downgrade':
      return {
        tone: 'warn',
        text: `已安装 ${current}：本包为较旧版本 v${manifest.version}，确认后将切换到 v${manifest.version}（降级，旧版本保留）。`,
      }
    case 'same':
      return {
        tone: 'warn',
        text: `已安装同版本 ${current}：确认后将覆盖该版本的内容。`,
      }
    case 'builtin':
      return {
        tone: 'error',
        text: `插件 id「${manifest.id}」与内置插件相同：内置插件不可覆盖，无法安装。请修改插件 id 后再导入。`,
      }
    default:
      return null
  }
}

/**
 * 插件导入预览与确认。
 *
 * 解析/校验（previewImport）与落盘（install）分离：这里只展示预览结果，
 * 用户确认后宿主会按源路径重新读取并校验，不信任渲染层传回的内容。
 */
export function PluginImportModal({
  preview,
  projects,
  onClose,
  onInstalled,
}: PluginImportModalProps): React.JSX.Element {
  const [enable, setEnable] = useState(true)
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setEnable(true)
    setProjectIds([])
    setBusy(false)
    setError('')
  }, [preview])

  const manifest = preview?.manifest
  const conflict = preview ? conflictInfo(preview) : null
  const permissions = manifest ? describePluginPermissions(manifest.permissions) : []
  const permissionChange = preview
    ? diffPermissions(preview.previousPermissions, manifest?.permissions)
    : null
  const blocked = busy || preview?.conflict === 'builtin'

  function close(): void {
    if (busy) return
    onClose()
  }

  async function install(): Promise<void> {
    if (!preview || blocked) return
    setBusy(true)
    setError('')
    try {
      const snapshot = await pluginsBridge().install({
        path: preview.sourcePath,
        enable,
        projectIds,
      })
      notify.success({
        title: `已安装插件 ${preview.manifest.name}`,
        description: enable
          ? '已启用；可在插件详情中填写配置或设置项目范围。'
          : '未启用；可在插件中心随时启用。',
      })
      onInstalled(snapshot)
    } catch (cause) {
      const message = formatIpcError(cause)
      setError(message)
      notify.error({ title: '安装插件失败', description: message })
      setBusy(false)
    }
  }

  return (
    <Modal
      open={preview !== null}
      onClose={close}
      title="导入插件"
      description={preview ? `来源：${preview.sourcePath}` : undefined}
      size="lg"
      footer={
        <>
          <button
            type="button"
            className="ui-button ui-button-ghost"
            disabled={busy}
            onClick={close}
          >
            取消
          </button>
          <button
            type="button"
            className="ui-button ui-button-primary"
            disabled={blocked}
            onClick={() => void install()}
          >
            {busy ? '安装中…' : '确认安装'}
          </button>
        </>
      }
    >
      {preview && manifest ? (
        <div className="plugin-import">
          <div className="plugin-import-meta">
            <div className="plugin-import-title">
              <strong>{manifest.name}</strong>
              <span className="plugin-card-version">v{manifest.version}</span>
              <span className="plugin-badge plugin-source-local">
                {preview.sourceKind === 'directory' ? '本地目录' : '插件文件'}
              </span>
            </div>
            <span className="muted">{manifest.description}</span>
            <div className="plugin-import-facts">
              <span>id：{manifest.id}</span>
              {manifest.author ? <span>作者：{manifest.author.name}</span> : null}
              {manifest.category ? <span>分类：{manifest.category}</span> : null}
              {manifest.license ? <span>许可：{manifest.license}</span> : null}
              <span>
                {preview.fileCount} 个文件 · {formatPluginBytes(preview.totalBytes)}
              </span>
            </div>
          </div>

          {conflict ? (
            <div
              className={`alert ${conflict.tone === 'error' ? 'error' : 'warn'} plugin-import-conflict`}
              role={conflict.tone === 'error' ? 'alert' : undefined}
            >
              {conflict.text}
            </div>
          ) : null}

          <div className="plugin-import-section">
            <h3>能力</h3>
            <p className="muted">
              技能 {preview.capabilities.skills.length} 个 · 快捷指令{' '}
              {preview.capabilities.commands.length} 个 · MCP 服务{' '}
              {preview.capabilities.mcpServers.length} 个
            </p>
            {preview.capabilities.skills.length +
              preview.capabilities.commands.length +
              preview.capabilities.mcpServers.length >
            0 ? (
              <ul className="plugin-import-list">
                {preview.capabilities.skills.length > 0 ? (
                  <li>
                    <span>技能</span>
                    <span className="muted">
                      {preview.capabilities.skills.map((skill) => skill.namespaced).join('、')}
                    </span>
                  </li>
                ) : null}
                {preview.capabilities.commands.length > 0 ? (
                  <li>
                    <span>快捷指令</span>
                    <span className="muted">
                      {preview.capabilities.commands
                        .map((command) => `/${command.name}`)
                        .join('、')}
                    </span>
                  </li>
                ) : null}
                {preview.capabilities.mcpServers.length > 0 ? (
                  <li>
                    <span>MCP 服务</span>
                    <span className="muted">
                      {preview.capabilities.mcpServers
                        .map((server) => `${server.name}（${server.transport}）`)
                        .join('、')}
                    </span>
                  </li>
                ) : null}
              </ul>
            ) : (
              <p className="muted">该插件没有声明技能、快捷指令或 MCP 服务。</p>
            )}
          </div>

          <div className="plugin-import-section">
            <h3>权限声明</h3>
            {permissions.length > 0 ? (
              <ul className="plugin-import-perm">
                {permissions.map((item) => (
                  <li key={`${item.kind}:${item.label}`}>
                    {item.label}
                    {item.detail ? `（${item.detail}）` : ''}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">未声明额外权限。</p>
            )}
          </div>

          {permissionChange ? (
            <div className="alert warn plugin-import-permission-change" role="status">
              <strong>权限与已安装版本不同</strong>
              {permissionChange.added.length > 0 ? (
                <div>
                  新增权限：{permissionChange.added.join('、')}。确认安装视为同意新版本申请的权限。
                </div>
              ) : null}
              {permissionChange.removed.length > 0 ? (
                <div>移除权限：{permissionChange.removed.join('、')}。</div>
              ) : null}
            </div>
          ) : null}

          {preview.warnings.length > 0 ? (
            <div className="plugin-import-warnings" role="status">
              <strong>校验提示</strong>
              <ul>
                {preview.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {preview.hasSecrets ? (
            <div className="alert warn plugin-import-secrets">
              该插件包含敏感配置项：安装后需在插件详情中填写；凭据加密保存，不随导出携带。
            </div>
          ) : null}

          {preview.conflict !== 'builtin' ? (
            <div className="plugin-import-options">
              <Switch
                checked={enable}
                onChange={setEnable}
                disabled={busy}
                aria-label="安装后启用"
              >
                安装后启用
              </Switch>
              <div className="plugin-import-projects">
                <span className="plugin-config-label">同时启用到的项目（可选）</span>
                <Select
                  multiple
                  size="sm"
                  placeholder="选择项目（可多选）"
                  value={projectIds}
                  onChange={(value) => setProjectIds(value)}
                  options={projects.map((project) => ({
                    value: project.id,
                    label: project.name,
                  }))}
                  aria-label="安装后启用的项目"
                  disabled={busy}
                  emptyText="还没有项目"
                />
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="alert error plugin-import-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  )
}
