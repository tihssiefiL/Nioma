import { useState } from 'react'
import { AppearancePanel } from './AppearancePanel'
import { ChannelsPanel } from './ChannelsPanel'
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

type Section =
  | 'appearance'
  | 'shortcuts'
  | 'sound'
  | 'channels'
  | 'git'
  | 'mcp'
  | 'memory'
  | 'skills'
  | 'schedule'
  | 'about'
  | 'diagnostics'
  | 'ui'

const SECTIONS: Array<{ id: Section; label: string }> = [
  { id: 'appearance', label: '外观' },
  { id: 'shortcuts', label: '快捷键' },
  { id: 'sound', label: '声音' },
  { id: 'channels', label: '模型渠道' },
  { id: 'git', label: 'Git' },
  { id: 'mcp', label: 'MCP 服务器' },
  { id: 'memory', label: '长期记忆' },
  { id: 'skills', label: '技能' },
  { id: 'schedule', label: '定时任务' },
  { id: 'about', label: '关于' },
  { id: 'diagnostics', label: '诊断' },
  { id: 'ui', label: '界面组件' },
]

interface SettingsViewProps {
  onBack: () => void
}

/** Dedicated full-window settings page with its own section navigation. */
export function SettingsView({ onBack }: SettingsViewProps): React.JSX.Element {
  const [section, setSection] = useState<Section>('appearance')

  return (
    <div className="settings-page">
      <aside className="settings-nav">
        <div className="titlebar-drag" aria-hidden="true" />
        <button type="button" className="ghost settings-back" onClick={onBack}>
          ← 返回对话
        </button>
        <h1>设置</h1>
        <nav className="nav">
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={section === item.id ? 'nav-item active' : 'nav-item'}
              onClick={() => setSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>
      </aside>

      <div className="settings-content">
        {section === 'appearance' ? <AppearancePanel /> : null}
        {section === 'shortcuts' ? <ShortcutsPanel /> : null}
        {section === 'sound' ? <TaskSoundSettings /> : null}
        {section === 'channels' ? <ChannelsPanel /> : null}
        {section === 'git' ? <GitPreferencesPanel /> : null}
        {section === 'mcp' ? <McpPanel /> : null}
        {section === 'memory' ? <MemoryPanel /> : null}
        {section === 'skills' ? <SkillsPanel /> : null}
        {section === 'schedule' ? <SchedulePanel /> : null}
        {section === 'about' ? <AboutPanel /> : null}
        {section === 'diagnostics' ? <DiagnosticsPanel /> : null}
        {section === 'ui' ? <UiKitPreview /> : null}
      </div>
    </div>
  )
}