import type { PluginInfo } from '@nioma/protocol'
import { Switch } from '../../ui'
import {
  PLUGIN_SOURCE_LABEL,
  pluginCapabilitySummary,
  pluginStatusLabel,
} from './plugin-meta'

export interface PluginCardProps {
  plugin: PluginInfo
  /** 该插件的启停 IPC 正在途中（开关禁用，避免重复提交）。 */
  busy?: boolean
  onOpen: (plugin: PluginInfo) => void
  onConfigure: (plugin: PluginInfo) => void
  onToggle: (plugin: PluginInfo, enabled: boolean) => void
}

/**
 * 插件中心卡片：名称/版本/来源、描述、能力摘要、状态徽标与启停开关。
 *
 * 卡片主体是一个打开详情的按钮（可键盘聚焦），启停开关与「配置」按钮是
 * 并列在操作栏里的独立控件，不嵌套在按钮内部。
 */
export function PluginCard({
  plugin,
  busy = false,
  onOpen,
  onConfigure,
  onToggle,
}: PluginCardProps): React.JSX.Element {
  const { manifest } = plugin
  const summary = pluginCapabilitySummary(plugin.capabilities)

  return (
    <article className="plugin-card" data-plugin-id={manifest.id}>
      <button
        type="button"
        className="plugin-card-open"
        aria-label={`查看插件 ${manifest.name} 详情`}
        onClick={() => onOpen(plugin)}
      >
        <div className="plugin-card-top">
          <div className="plugin-card-title-wrap">
            <span className="plugin-card-name">{manifest.name}</span>
            <span className="plugin-card-version">v{plugin.activeVersion}</span>
          </div>
          <span className={`plugin-badge plugin-source-${plugin.source}`}>
            {PLUGIN_SOURCE_LABEL[plugin.source]}
          </span>
        </div>
        <p className="plugin-card-desc">{manifest.description || '（无描述）'}</p>
        <div className="plugin-card-caps">
          <span
            className={`plugin-status plugin-status-${plugin.status}`}
            title={plugin.problem}
          >
            {pluginStatusLabel(plugin.status)}
          </span>
          <span className="plugin-card-cap-text">{summary}</span>
        </div>
        {plugin.problem ? <p className="plugin-card-problem">{plugin.problem}</p> : null}
        {plugin.missingConfig.length > 0 && plugin.status === 'unconfigured' ? (
          <p className="plugin-card-problem plugin-card-missing">
            待填写配置：{plugin.missingConfig.join('、')}
          </p>
        ) : null}
      </button>
      <div className="plugin-card-actions">
        <Switch
          checked={plugin.enabled}
          disabled={busy}
          onChange={(next) => onToggle(plugin, next)}
          aria-label={`启用插件 ${manifest.name}`}
        />
        <button
          type="button"
          className="ghost plugin-card-config"
          aria-label={`配置插件 ${manifest.name}`}
          onClick={() => onConfigure(plugin)}
        >
          配置
        </button>
      </div>
    </article>
  )
}
