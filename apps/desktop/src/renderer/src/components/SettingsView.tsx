import { useAtom } from 'jotai'
import { settingsSectionAtom, type SettingsSection } from '../atoms/app-view-atoms'
import { AppearancePanel } from './AppearancePanel'
import { ChannelsPanel } from './ChannelsPanel'
import { ExpertPanel } from './ExpertPanel'
import { McpPanel } from './McpPanel'
import { MemoryPanel } from './MemoryPanel'
import { ShortcutsPanel } from './ShortcutsPanel'
import { SkillsPanel } from './SkillsPanel'
import { SchedulePanel } from './SchedulePanel'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { GitPreferencesPanel } from './GitPreferencesPanel'
import { TaskSoundSettings } from './TaskSoundSettings'
import { UiKitPreview } from './UiKitPreview'
import { AboutPanel } from './AboutPanel'

type Section = SettingsSection

const SECTION_GROUPS: Array<{ label: string; items: Array<{ id: Section; label: string }> }> = [
  {
    label: '通用',
    items: [
      { id: 'appearance', label: '外观' },
      { id: 'shortcuts', label: '快捷键' },
      { id: 'sound', label: '声音' },
    ],
  },
  {
    label: '连接',
    items: [
      { id: 'channels', label: '模型渠道' },
      { id: 'git', label: 'Git' },
      { id: 'mcp', label: 'MCP 服务器' },
    ],
  },
  {
    label: '记忆与任务',
    items: [
      { id: 'memory', label: '长期记忆' },
      { id: 'skills', label: '技能' },
      { id: 'experts', label: '专家' },
      { id: 'schedule', label: '定时任务' },
    ],
  },
  {
    label: '系统',
    items: [
      { id: 'about', label: '关于' },
      { id: 'diagnostics', label: '诊断' },
      { id: 'ui', label: '界面组件' },
    ],
  },
]

interface SettingsViewProps {
  onBack: () => void
}

/** Dedicated full-window settings page with its own section navigation. */
export function SettingsView({ onBack }: SettingsViewProps): React.JSX.Element {
  // 分区放 atom：需求分析入口在「没有可用专家」时直接跳到这里并选中「专家」。
  const [section, setSection] = useAtom(settingsSectionAtom)

  return (
    <div className="settings-page">
      <aside className="settings-nav">
        <div className="titlebar-drag" aria-hidden="true" />
        <button type="button" className="ghost settings-back" onClick={onBack}>
          ← 返回对话
        </button>
        <h1>设置</h1>
        <div className="settings-nav-scroll">
          <nav className="nav settings-nav-groups">
            {SECTION_GROUPS.map((group) => (
              <div key={group.label} className="nav-group">
                <div className="nav-group-label" aria-hidden="true">
                  {group.label}
                </div>
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={section === item.id ? 'nav-item active' : 'nav-item'}
                    onClick={() => setSection(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            ))}
          </nav>
        </div>
      </aside>

      <div className="settings-content" key={section}>
        {section === 'appearance' ? <AppearancePanel /> : null}
        {section === 'shortcuts' ? <ShortcutsPanel /> : null}
        {section === 'sound' ? <TaskSoundSettings /> : null}
        {section === 'channels' ? <ChannelsPanel /> : null}
        {section === 'git' ? <GitPreferencesPanel /> : null}
        {section === 'mcp' ? <McpPanel /> : null}
        {section === 'memory' ? <MemoryPanel /> : null}
        {section === 'experts' ? <ExpertPanel /> : null}
        {section === 'skills' ? <SkillsPanel /> : null}
        {section === 'schedule' ? <SchedulePanel /> : null}
        {section === 'about' ? <AboutPanel /> : null}
        {section === 'diagnostics' ? <DiagnosticsPanel /> : null}
        {section === 'ui' ? <UiKitPreview /> : null}
      </div>
    </div>
  )
}