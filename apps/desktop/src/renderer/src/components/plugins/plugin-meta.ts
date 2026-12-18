import type {
  PluginCapabilitySummary,
  PluginSource,
  PluginStatus,
} from '@nioma/protocol'

export const PLUGIN_SOURCE_LABEL: Record<PluginSource, string> = {
  builtin: '内置',
  local: '本地',
  marketplace: '市场',
}

export const PLUGIN_STATUS_LABEL: Record<PluginStatus, string> = {
  enabled: '已启用',
  disabled: '已禁用',
  unconfigured: '需配置',
  error: '错误',
  incompatible: '不兼容',
}

/** 状态/来源一致的展示标签；未收录的意外值原样回退。 */
export function pluginStatusLabel(status: PluginStatus): string {
  return PLUGIN_STATUS_LABEL[status] ?? status
}

/** 「N 个技能 · N 个指令 · N 个 MCP」一行能力摘要。 */
export function pluginCapabilitySummary(capabilities: PluginCapabilitySummary): string {
  return `${capabilities.skills.length} 个技能 · ${capabilities.commands.length} 个指令 · ${capabilities.mcpServers.length} 个 MCP`
}

/**
 * 不靠会话指定也能生效的状态：已启用，或仅缺必填配置（技能/指令照常注入，
 * 只是依赖缺失配置的 MCP 服务器会被跳过）。
 */
export function isPluginUsable(info: { status: PluginStatus }): boolean {
  return info.status === 'enabled' || info.status === 'unconfigured'
}

/** 文件体积的可读格式（导入预览的文件总量）。 */
export function formatPluginBytes(size: number): string {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}
