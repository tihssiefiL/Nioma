import { useEffect } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'

export function ProjectList(): React.JSX.Element {
  const [projects, setProjects] = useAtom(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const setActiveId = useSetAtom(activeProjectIdAtom)

  useEffect(() => {
    void window.nioma.projects
      .list()
      .then((list) => setProjects(list))
      .catch(() => setProjects([]))
  }, [setProjects])

  // Agent sessions are scoped to the active project, so one must always be
  // selected: default to the first on load and fall over when the active
  // project is removed.
  useEffect(() => {
    if (activeId && projects.some((project) => project.id === activeId)) return
    setActiveId(projects[0]?.id ?? null)
  }, [activeId, projects, setActiveId])

  async function add(): Promise<void> {
    try {
      const project = await window.nioma.projects.add()
      if (project) {
        setProjects(await window.nioma.projects.list())
        setActiveId(project.id)
      }
    } catch (cause) {
      console.error(cause)
    }
  }

  async function remove(id: string): Promise<void> {
    if (!window.confirm('移除这个项目？目录本身不会被删除。')) return
    try {
      await window.nioma.projects.remove(id)
      setProjects(await window.nioma.projects.list())
      if (activeId === id) setActiveId(null)
    } catch (cause) {
      console.error(cause)
    }
  }

  return (
    <section className="projects">
      <header className="projects-header">
        <span>项目</span>
        <button type="button" className="ghost" onClick={() => void add()}>
          +
        </button>
      </header>

      {projects.length === 0 ? (
        <p className="muted projects-empty">还没有项目，点 + 导入一个目录。</p>
      ) : (
        <ul className="project-list">
          {projects.map((project) => (
            <li
              key={project.id}
              className={project.id === activeId ? 'project-item active' : 'project-item'}
            >
              <button type="button" className="project-name" onClick={() => setActiveId(project.id)}>
                {project.name}
              </button>
              <button
                type="button"
                className="ghost project-remove"
                onClick={() => void remove(project.id)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
