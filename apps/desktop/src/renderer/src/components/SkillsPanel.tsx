import { useEffect, useState } from 'react'
import type { SkillInfo } from '@nioma/protocol'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

function formatLastUsed(at: number): string {
  const date = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function SkillsPanel(): React.JSX.Element {
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh(): Promise<void> {
    try {
      setSkills(await window.nioma.skills.list())
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>技能</h2>
          <p className="muted">
            全局技能放 <code>~/.nioma/skills/名称/SKILL.md</code>，项目技能放
            <code>项目根/.nioma/skills/名称/SKILL.md</code>（frontmatter 含 name、description，同名时项目优先）。
            目录会注入上下文，Agent 需要时调用 skill 工具按需加载正文，并记录使用率。
          </p>
        </div>
        <button type="button" onClick={() => void refresh()}>
          刷新
        </button>
      </header>

      {error ? <div className="alert error">{error}</div> : null}

      {skills.length === 0 ? (
        <div className="empty">
          <p>还没有发现技能。</p>
          <p className="muted">在 ~/.nioma/skills 或项目根/.nioma/skills 下创建技能目录后点刷新。</p>
        </div>
      ) : (
        <ul className="skill-list">
          {skills.map((skill) => (
            <li key={skill.name} className="skill-item">
              <div className="skill-name">
                {skill.name}
                {skill.origin === 'project' ? <span className="skill-origin">项目</span> : null}
                {skill.stale ? <span className="skill-stale">30 天未用</span> : null}
              </div>
              <div className="skill-desc">{skill.description || '（无描述）'}</div>
              <div className="skill-usage">
                {skill.usage
                  ? `已用 ${skill.usage.count} 次 · 最近 ${formatLastUsed(skill.usage.lastUsed)}`
                  : '未使用'}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}