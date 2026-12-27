import { Button } from '../ui'
import { useDismissLayer } from '../ui/hooks'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { useEffect } from 'react'
import {
  settingsFormDirtyAtom,
  settingsSectionAtom,
  type SettingsSection,
} from '../atoms/app-view-atoms'
import { confirmDiscardUnsaved } from '../lib/settings-feedback'
import { markUpdateBadgeViewedAtom, updateBadgeAtom } from '../atoms/update-atoms'
import { AppearancePanel } from './AppearancePanel'
import { AnalysisBudgetPanel } from './AnalysisBudgetPanel'
import { ChannelsPanel } from './ChannelsPanel'
import { ExpertPanel } from './ExpertPanel'
import { McpPanel } from './McpPanel'
import { WorkerPanel } from './WorkerPanel'
import { RemotePanel } from './RemotePanel'
import { MemoryPanel } from './MemoryPanel'
import { ShortcutsPanel } from './ShortcutsPanel'
import { SkillsPanel } from './SkillsPanel'
import { SchedulePanel } from './SchedulePanel'
import { PluginCenterPanel } from './plugins/PluginCenter'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { ExecutionRecordsPanel } from './ExecutionRecordsPanel'
import { DiskPanel } from './DiskPanel'
import { UsagePanel } from './UsagePanel'
import { TerminalPreferencesPanel } from './TerminalPreferencesPanel'
import { GitPreferencesPanel } from './GitPreferencesPanel'
import { TaskSoundSettings } from './TaskSoundSettings'
import { TerminalLogsPanel } from './TerminalLogsPanel'
import { EnvironmentPanel } from './EnvironmentPanel'
import { UiKitPreview } from './UiKitPreview'
import { AboutPanel } from './AboutPanel'
import { DataSecurityPanel } from './DataSecurityPanel'

type Section = SettingsSection

const SECTION_GROUPS: Array<{ label: string; items: Array<{ id: Section; label: string }> }> = [
  {
    label: '通用',
    items: [
      { id: 'appearance', label: '外观与对话' },
      { id: 'shortcuts', label: '快捷键' },
      { id: 'sound', label: '声音' },
    ],
  },
  {
    label: '连接',
    items: [
      { id: 'channels', label: '模型渠道' },
      { id: 'git', label: 'Git' },
      { id: 'terminal', label: '终端' },
      { id: 'mcp', label: 'MCP 服务器' },
      { id: 'worker', label: '外部接管' },
      { id: 'remote', label: '远程连接' },
    ],
  },
  {
    label: '记忆与任务',
    items: [
      { id: 'memory', label: '长期记忆' },
      { id: 'skills', label: '技能' },
      { id: 'experts', label: '专家' },
      { id: 'analysis', label: '需求分析' },
      { id: 'schedule', label: '定时任务' },
    ],
  },
  {
    label: '扩展',
    items: [
      { id: 'plugins', label: '插件' },
    ],
  },
  {
    label: '系统',
    items: [
      { id: 'execution', label: '执行详情' },
      { id: 'usage', label: '用量统计' },
      { id: 'disk', label: '磁盘管理' },
      { id: 'environment', label: '环境检查' },
      { id: 'logs', label: '日志管理' },
      { id: 'diagnostics', label: '诊断' },
      { id: 'data-security', label: '数据与安全' },
      { id: 'ui', label: '界面组件' },
      { id: 'about', label: '关于' },
    ],
  },
]

/** 分区 → 导航里显示的中文名；右侧顶部标题栏用同一份文案，不另写一遍。 */
function sectionLabel(id: Section, groups: typeof SECTION_GROUPS): string {
  for (const group of groups) {
    for (const item of group.items) if (item.id === id) return item.label
  }
  return '设置'
}

interface SettingsViewProps {
  onBack: () => void
}

/**
 * 「界面组件」是开发期的组件预览（UiKitPreview），不进正式设置页。
 * 抽成纯函数便于单测两种构建态的导航结构。
 */
export function buildSectionGroups(isDev: boolean): typeof SECTION_GROUPS {
  if (isDev) return SECTION_GROUPS
  return SECTION_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.id !== 'ui'),
  })).filter((group) => group.items.length > 0)
}

/** Dedicated full-window settings page with its own section navigation. */
export function SettingsView({ onBack }: SettingsViewProps): React.JSX.Element {
  // 分区放 atom：需求分析入口在「没有可用专家」时直接跳到这里并选中「专家」。
  const [section, setSection] = useAtom(settingsSectionAtom)
  // 子页表单（渠道/MCP）有未保存修改时，切分区与返回都要先确认，不能静默丢草稿。
  const formDirty = useAtomValue(settingsFormDirtyAtom)
  const setFormDirty = useSetAtom(settingsFormDirtyAtom)
  const groups = buildSectionGroups(import.meta.env.DEV)
  const showUpdateBadge = useAtomValue(updateBadgeAtom)
  const markUpdateBadgeViewed = useSetAtom(markUpdateBadgeViewedAtom)
  // 用户进过一次「关于」就算看过更新引导，红点熄灭。
  useEffect(() => {
    if (section === 'about') markUpdateBadgeViewed()
  }, [section, markUpdateBadgeViewed])

  async function guardedLeave(leave: () => void): Promise<void> {
    if (formDirty) {
      const ok = await confirmDiscardUnsaved()
      if (!ok) return
      setFormDirty(false)
    }
    leave()
  }

  // Esc 返回对话。走共用的层级栈：弹窗 / 菜单 / 快捷键录制开着时它们在上面，
  // Esc 先关它们；只有在设置页本身是最上层时才会退出。
  useDismissLayer(true, () => void guardedLeave(onBack))

  return (
    <div className="settings-page">
      <aside className="settings-nav">
        <div className="titlebar-drag" aria-hidden="true" />
        <Button
          variant="ghost"
          className="ghost settings-back"
          onClick={() => void guardedLeave(onBack)}
        >
          <span className="back-arrow">←</span> 返回对话 (Esc)
        </Button>
        <h1>设置</h1>
        <div className="settings-nav-scroll">
          <nav className="nav settings-nav-groups">
            {groups.map((group) => (
              <div key={group.label} className="nav-group">
                <div className="nav-group-label" aria-hidden="true">
                  {group.label}
                </div>
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={section === item.id ? 'nav-item active' : 'nav-item'}
                    onClick={() => {
                      if (section !== item.id) void guardedLeave(() => setSection(item.id))
                    }}
                  >
                    {item.label}
                    {item.id === 'about' && showUpdateBadge ? (
                      <span className="update-badge-dot inline" aria-hidden="true" />
                    ) : null}
                  </button>
                ))}
              </div>
            ))}
          </nav>
        </div>
      </aside>

      <div className="settings-main">
        {/* 右侧页头：写当前分区名，带底色，固定在滚动内容上方不随内容滚走。
            同时承担窗口拖拽区——标题栏被隐藏了，右侧需要一个能按住拖窗口的地方。 */}
        <header className="settings-content-header">
          {/* 不用 heading 语义：面板标题已经是 h2，两个同名 heading 会让
              findByRole('heading', { name }) 撞车。这里只是导航当前位置。 */}
          <span className="settings-content-title">{sectionLabel(section, groups)}</span>
        </header>

        <div className="settings-content" key={section}>
          {section === 'appearance' ? <AppearancePanel /> : null}
          {section === 'shortcuts' ? <ShortcutsPanel /> : null}
          {section === 'sound' ? <TaskSoundSettings /> : null}
          {section === 'channels' ? <ChannelsPanel /> : null}
          {section === 'terminal' ? <TerminalPreferencesPanel /> : null}
          {section === 'git' ? <GitPreferencesPanel /> : null}
          {section === 'mcp' ? <McpPanel /> : null}
          {section === 'worker' ? <WorkerPanel /> : null}
          {section === 'remote' ? <RemotePanel /> : null}
          {section === 'memory' ? <MemoryPanel /> : null}
          {section === 'experts' ? <ExpertPanel /> : null}
          {section === 'analysis' ? <AnalysisBudgetPanel /> : null}
          {section === 'skills' ? <SkillsPanel /> : null}
          {section === 'schedule' ? <SchedulePanel /> : null}
          {section === 'plugins' ? <PluginCenterPanel /> : null}
          {section === 'about' ? <AboutPanel /> : null}
          {section === 'execution' ? <ExecutionRecordsPanel /> : null}
          {section === 'usage' ? <UsagePanel /> : null}
          {section === 'disk' ? <DiskPanel /> : null}
          {section === 'environment' ? <EnvironmentPanel /> : null}
          {section === 'logs' ? <TerminalLogsPanel /> : null}
          {section === 'diagnostics' ? <DiagnosticsPanel /> : null}
          {section === 'data-security' ? <DataSecurityPanel /> : null}
          {section === 'ui' && import.meta.env.DEV ? <UiKitPreview /> : null}
        </div>
      </div>
    </div>
  )
}