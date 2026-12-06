import { useEffect, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import type { ProjectInfo } from '@nioma/protocol'
import { Tooltip, confirm } from '../ui'
import { ArchiveIcon, TrashIcon, UnarchiveIcon } from '../ui/icons'
import { pickActiveProject, splitProjects } from '../lib/project-groups'

export function ProjectList(): React.JSX.Element {
  const [projects, setProjects] = useAtom(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const setActiveId = useSetAtom(activeProjectIdAtom)
  const [archiveOpen, setArchiveOpen] = useState(false)

  useEffect(() => {
    void window.nioma.projects
      .list()
      .then((list) => setProjects(list))
      .catch(() => setProjects([]))
  }, [setProjects])

  const { recent, archived: archivedList } = splitProjects(projects)
  const activeIsArchived =
    activeId !== null && archivedList.some((project) => project.id === activeId)

  // Agent sessions are scoped to the active project, so one must always be
  // selected: default to the first non-archived project on load, and fall over
  // when the active project is removed. An archived project that is still
  // selected stays selected —归档只是把行收起来，不是把用户正在看的东西关掉。
  useEffect(() => {
    if (activeId && projects.some((project) => project.id === activeId)) return
    setActiveId(pickActiveProject(projects)?.id ?? null)
  }, [activeId, projects, setActiveId])

  // 归档组默认折叠；当前项目一旦落进归档，就把它展开，否则高亮的那一行会藏
  // 在折起来的组里。
  useEffect(() => {
    if (activeIsArchived) setArchiveOpen(true)
  }, [activeIsArchived])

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

  /** 归档 / 取消归档：可逆、无二次确认，只把行在最近列表与归档组之间搬家。
   *  目录授权、目录监听和会话历史都不受影响。 */
  async function toggleArchive(project: ProjectInfo, archived: boolean): Promise<void> {
    try {
      await window.nioma.projects.setArchived(project.id, archived)
      setProjects(await window.nioma.projects.list())
      if (archived) setArchiveOpen(true)
    } catch (cause) {
      console.error(cause)
    }
  }

  async function remove(project: ProjectInfo): Promise<void> {
    const ok = await confirm({
      title: '移除项目？',
      content: `「${project.name}」只是从项目列表移除；磁盘上的目录和文件都不会被删除，之后可以重新添加。注意它的会话也会从列表消失——只想收起侧栏请用「归档」。`,
      okText: '移除',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await window.nioma.projects.remove(project.id)
      setProjects(await window.nioma.projects.list())
      if (activeId === project.id) setActiveId(null)
    } catch (cause) {
      console.error(cause)
    }
  }

  function renderRow(project: ProjectInfo): React.JSX.Element {
    const archived = project.archived === true
    return (
      <li
        key={project.id}
        className={project.id === activeId ? 'project-item active' : 'project-item'}
      >
        <button type="button" className="project-name" onClick={() => setActiveId(project.id)}>
          {project.name}
        </button>
        <Tooltip label={archived ? '取消归档 · 放回最近列表' : '归档 · 收进下方归档组'}>
          <button
            type="button"
            className="row-action project-archive"
            aria-label={archived ? `取消归档项目：${project.name}` : `归档项目：${project.name}`}
            onClick={() => void toggleArchive(project, !archived)}
          >
            {archived ? <UnarchiveIcon /> : <ArchiveIcon />}
          </button>
        </Tooltip>
        <Tooltip label="移除 · 不删除磁盘目录">
          <button
            type="button"
            className="row-action project-remove"
            aria-label={`移除项目：${project.name}`}
            onClick={() => void remove(project)}
          >
            <TrashIcon />
          </button>
        </Tooltip>
      </li>
    )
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
        <div className="list-groups">
          {recent.length === 0 ? (
            <p className="muted projects-empty">
              最近列表是空的，项目都收在下方「归档」里。
            </p>
          ) : (
            <ul className="project-list">{recent.map(renderRow)}</ul>
          )}

          {archivedList.length > 0 ? (
            <div className="archive-group">
              <button
                type="button"
                className="archive-toggle"
                aria-expanded={archiveOpen}
                onClick={() => setArchiveOpen((open) => !open)}
              >
                <span className="archive-caret" aria-hidden="true">
                  {archiveOpen ? '▾' : '▸'}
                </span>
                归档 · {archivedList.length}
              </button>
              {archiveOpen ? <ul className="project-list">{archivedList.map(renderRow)}</ul> : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}
