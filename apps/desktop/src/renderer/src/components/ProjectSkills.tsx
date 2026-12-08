import { useEffect, useMemo, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { ProjectInfo, SkillInfo, SkillSource } from '@nioma/protocol'
import { projectsAtom } from '../atoms/project-atoms'
import { refreshSkillsAtom, skillsSnapshotAtom } from '../atoms/skill-atoms'
import { Checkbox, Input, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

const SOURCE_LABEL: Partial<Record<SkillSource, string>> = {
  builtin: '内置',
  user: '用户',
}

/**
 * 技能 Tab：本项目视角的技能激活管理。
 *
 * 与设置页技能库分工：库页管实体与全局开关，这里管「本项目用什么」。
 * 项目级激活 = 按名引用库内技能，不复制文件；全局启用的技能无需引用。
 * 三态展示：全局已启用 / 本项目已引用（行内开关）/ 未激活。
 * 失效引用（技能已删）单独提示并可一键清除。
 */
export function ProjectSkills({ project }: { project: ProjectInfo }): React.JSX.Element {
  const skills = useAtomValue(skillsSnapshotAtom).skills
  const refreshSkills = useSetAtom(refreshSkillsAtom)
  const [projects, setProjects] = useAtom(projectsAtom)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')

  useEffect(() => {
    void refreshSkills().catch(() => undefined)
  }, [refreshSkills])

  const refs = project.skillRefs ?? []
  // 候选 = 库内实体（内置 + 用户）；遗留项目技能随项目自动可见，不需要引用。
  const library = skills.filter((skill) => skill.source !== 'project-legacy')
  const existing = refs.filter((name) => library.some((skill) => skill.name === name))
  const missing = refs.filter((name) => !library.some((skill) => skill.name === name))
  const refSet = new Set(refs)
  const legacyCount = skills.filter(
    (skill) =>
      skill.source === 'project-legacy' && skill.location.startsWith(`${project.root}/`),
  ).length

  const q = query.trim().toLowerCase()
  const visible = useMemo(
    () =>
      library.filter(
        (skill) =>
          !q ||
          skill.name.toLowerCase().includes(q) ||
          skill.description.toLowerCase().includes(q),
      ),
    [library, q],
  )

  async function update(next: string[]): Promise<void> {
    if (busy) return
    setBusy(true)
    const previous = project.skillRefs ?? []
    // 乐观更新：勾选态立即反映。受控 Checkbox 的 checked 来自 prop，
    // 若等 IPC 往返才更新，中途重渲染会把勾选回弹成旧值（闪烁）。
    setProjects((current) =>
      current.map((item) => (item.id === project.id ? { ...item, skillRefs: next } : item)),
    )
    try {
      const updated = await window.nioma.projects.setSkillRefs(project.id, next)
      setProjects((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      )
    } catch (cause) {
      setProjects((current) =>
        current.map((item) =>
          item.id === project.id ? { ...item, skillRefs: previous } : item,
        ),
      )
      notify.error({ title: '更新项目技能引用失败', description: formatIpcError(cause) })
    } finally {
      setBusy(false)
    }
  }

  function toggleRef(skill: SkillInfo, checked: boolean): void {
    const next = checked
      ? [...existing, skill.name]
      : existing.filter((name) => name !== skill.name)
    // 失效引用保留到用户显式清除，不随普通勾选误删。
    void update([...next, ...missing])
  }

  return (
    <section className="side-file-section project-skills">
      <header className="side-file-heading">
        <span>项目技能</span>
        <span className="muted">引用激活 · 不复制文件</span>
      </header>
      <div className="project-skills-body">
        <Input
          size="sm"
          placeholder="搜索技能"
          value={query}
          onChange={setQuery}
          aria-label="搜索项目技能"
        />
        {missing.length > 0 ? (
          <p className="project-skills-missing">
            {missing.length} 个引用已失效（{missing.join('、')}）。
            <button type="button" className="ghost" disabled={busy} onClick={() => void update(existing)}>
              清除
            </button>
          </p>
        ) : null}
        <div className="project-skills-list">
          {visible.length === 0 ? (
            <p className="muted">
              {library.length === 0 ? '技能库为空：到设置 → 技能导入' : '没有匹配的技能'}
            </p>
          ) : null}
          {visible.map((skill) => (
            <div key={`${skill.source}:${skill.name}`} className="pskill-row">
              <div className="pskill-main">
                <div className="pskill-name">
                  <span>{skill.name}</span>
                  <span className="skill-origin">{SOURCE_LABEL[skill.source] ?? skill.source}</span>
                </div>
                <p className="pskill-desc">{skill.description}</p>
              </div>
              {skill.global ? (
                <span className="muted pskill-state">全局已启用</span>
              ) : (
                <Checkbox
                  checked={refSet.has(skill.name)}
                  onChange={(checked) => toggleRef(skill, checked)}
                  aria-label={`引用 ${skill.name}`}
                >
                  引用
                </Checkbox>
              )}
            </div>
          ))}
        </div>
        {legacyCount > 0 ? (
          <p className="muted file-hint">
            {legacyCount} 个遗留技能随项目自动可见，可在技能库迁入库。
          </p>
        ) : null}
        <p className="muted file-hint">
          引用的技能在本项目的 Agent 会话中可见；全局启用的无需引用。导入/管理：设置 → 技能。
        </p>
      </div>
    </section>
  )
}