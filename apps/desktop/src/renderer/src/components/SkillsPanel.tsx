import { useEffect, useState } from 'react'
import type { SkillMeta } from '@nioma/protocol'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败'
}

export function SkillsPanel(): React.JSX.Element {
  const [skills, setSkills] = useState<SkillMeta[]>([])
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
            把技能放到 <code>~/.nioma/skills/名称/SKILL.md</code>（frontmatter 含 name、description）。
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
          <p className="muted">在 ~/.nioma/skills 下创建技能目录后点刷新。</p>
        </div>
      ) : (
        <ul className="skill-list">
          {skills.map((skill) => (
            <li key={skill.name} className="skill-item">
              <div className="skill-name">{skill.name}</div>
              <div className="skill-desc">{skill.description || '（无描述）'}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}