import { useState } from 'react'
import { AppearancePanel } from './AppearancePanel'
import { ChannelsPanel } from './ChannelsPanel'
import { MemoryPanel } from './MemoryPanel'
import { SkillsPanel } from './SkillsPanel'

type Section = 'appearance' | 'channels' | 'memory' | 'skills'

const SECTIONS: Array<{ id: Section; label: string }> = [
  { id: 'appearance', label: '外观' },
  { id: 'channels', label: '模型渠道' },
  { id: 'memory', label: '长期记忆' },
  { id: 'skills', label: '技能' },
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
        {section === 'channels' ? <ChannelsPanel /> : null}
        {section === 'memory' ? <MemoryPanel /> : null}
        {section === 'skills' ? <SkillsPanel /> : null}
      </div>
    </div>
  )
}