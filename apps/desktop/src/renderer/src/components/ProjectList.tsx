import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { activeProjectIdAtom, addProjectAtom, projectsAtom, refreshProjectsAtom } from '../atoms/project-atoms'
import { sessionsAtom } from '../atoms/session-atoms'
import { sessionIndicatorAtom, sessionStatusStyleAtom } from '../atoms/session-status-atoms'
import type { ProjectInfo } from '@nioma/protocol'
import { Tooltip, Menu, confirm, notify } from '../ui'
import { ArchiveIcon, FolderIcon, TrashIcon, UnarchiveIcon } from '../ui/icons'
import { formatIpcError } from '../lib/ipc-error'
import { fileManagerLabel } from '../lib/file-manager'
import { ProjectCreateDialog } from './ProjectCreateDialog'
import { pickActiveProject, splitProjects } from '../lib/project-groups'
import { deriveProjectIndicators, mergeProjectIndicators } from '../lib/project-status'
import { SESSION_STATUS_HINTS, SESSION_STATUS_LABELS } from '../lib/session-status'

export function ProjectList(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const setActiveId = useSetAtom(activeProjectIdAtom)
  const refreshProjects = useSetAtom(refreshProjectsAtom)
  const importProject = useSetAtom(addProjectAtom)
  const [archiveOpen, setArchiveOpen] = useState(false)
  /** 「创建空白项目」对话框：与「从已有文件夹创建」并列的另一个新建入口。 */
  const [createOpen, setCreateOpen] = useState(false)
  // 会话指示器本来就是全局派生的（后台会话的缓存持续更新），这里只是把同一份
  // 状态按项目汇总一层：切走项目后「执行中 / 待回复」依然在项目行上可见。
  const sessions = useAtomValue(sessionsAtom)
  const indicators = useAtomValue(sessionIndicatorAtom)
  const statusStyle = useAtomValue(sessionStatusStyleAtom)
  const projectIndicators = deriveProjectIndicators(sessions, indicators)

  useEffect(() => {
    void refreshProjects()
  }, [refreshProjects])

  const { recent, archived: archivedList } = splitProjects(projects)
  const activeIsArchived =
    activeId !== null && archivedList.some((project) => project.id === activeId)
  // 归档组折叠时，组内项目的最高优先级状态要在组头留一个点：归档只是收起行，
  // 不能把「执行中 / 待回复」一起藏进折叠里。展开后各行自带状态，点就撤掉。
  const archivedIndicator = mergeProjectIndicators(
    archivedList.flatMap((project) => {
      const indicator = projectIndicators.get(project.id)
      return indicator ? [indicator] : []
    }),
  )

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

  async function addFromFolder(): Promise<void> {
    try {
      await importProject()
    } catch (cause) {
      // 选择框里挑了不能当项目根的路径（盘符根等）：必须当场说清楚，
      // 只进 console 的话界面看起来就是“点了没反应”。
      notify.error({ title: '导入项目失败', description: formatIpcError(cause) })
    }
  }

  /** 空白项目建好后：刷新列表并选中它，用户看到的直接是可用的新项目。 */
  async function handleCreated(project: ProjectInfo): Promise<void> {
    await refreshProjects()
    setActiveId(project.id)
  }

  /** 打开项目目录：托管项目默认建在 `~/.nioma/projects`，不给入口用户找不到文件。 */
  async function revealInFileManager(project: ProjectInfo): Promise<void> {
    try {
      await window.nioma.projects.openInFileManager(project.id)
    } catch (cause) {
      notify.error({ title: '打开项目文件夹失败', description: formatIpcError(cause) })
    }
  }

  /** 归档 / 取消归档：可逆、无二次确认，只把行在最近列表与归档组之间搬家。
   *  目录授权、目录监听和会话历史都不受影响。 */
  async function toggleArchive(project: ProjectInfo, archived: boolean): Promise<void> {
    try {
      await window.nioma.projects.setArchived(project.id, archived)
      await refreshProjects()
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
      await refreshProjects()
      if (activeId === project.id) setActiveId(null)
    } catch (cause) {
      console.error(cause)
    }
  }

  function renderRow(project: ProjectInfo): React.JSX.Element {
    const archived = project.archived === true
    const indicator = projectIndicators.get(project.id)
    const status = indicator?.status
    const blockedCount = indicator?.blockedCount ?? 0
    // 与会话行同一套视觉语言：左侧色条或行尾标签，跟随同一个外观偏好；
    // blocked 行加底色，颜色之外多一层「需要你」的语义。
    const classes = ['project-item']
    if (project.id === activeId) classes.push('active')
    if (status === 'blocked' && statusStyle !== 'off') classes.push('needs-attention')
    const statusText = status
      ? `${SESSION_STATUS_LABELS[status]}${status === 'blocked' && blockedCount > 1 ? ` ·${blockedCount}` : ''}`
      : null
    return (
      <li key={project.id} className={classes.join(' ')}>
        {status && statusStyle === 'bar' ? (
          <span className={`session-accent is-${status}`} aria-hidden="true" />
        ) : null}
        <button
          type="button"
          className="project-name"
          onClick={() => setActiveId(project.id)}
          title={status && statusText ? `${project.name} · ${statusText} · ${SESSION_STATUS_HINTS[status]}` : undefined}
        >
          {status && statusStyle === 'tag' ? (
            <span className="session-head">
              <span className="session-title">{project.name}</span>
              <span className={`session-tag is-${status}`}>{statusText}</span>
            </span>
          ) : (
            project.name
          )}
        </button>
        <Tooltip label={fileManagerLabel('dir')}>
          <button
            type="button"
            className="row-action project-reveal"
            aria-label={`${fileManagerLabel('dir')}项目文件夹：${project.name}`}
            onClick={() => void revealInFileManager(project)}
          >
            <FolderIcon />
          </button>
        </Tooltip>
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
        <Menu
          label="新建项目"
          align="start"
          triggerClassName="projects-add"
          triggerContent={<span aria-hidden="true">＋</span>}
          items={[
            {
              id: 'blank',
              label: '创建空白项目',
              onSelect: () => setCreateOpen(true),
            },
            {
              id: 'folder',
              label: '从已有文件夹创建',
              onSelect: () => void addFromFolder(),
            },
          ]}
        />
      </header>

      {projects.length === 0 ? (
        <p className="muted projects-empty">
          还没有项目，点 ＋ 创建空白项目或从已有文件夹创建。
        </p>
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
                {!archiveOpen && archivedIndicator && statusStyle !== 'off' ? (
                  <span
                    className={`legend-dot is-${archivedIndicator.status} archive-status-dot`}
                    title={`归档组内有会话${SESSION_STATUS_LABELS[archivedIndicator.status]}${
                      archivedIndicator.status === 'blocked' && archivedIndicator.blockedCount > 1
                        ? ` ·${archivedIndicator.blockedCount}`
                        : ''
                    }`}
                  />
                ) : null}
              </button>
              {archiveOpen ? <ul className="project-list">{archivedList.map(renderRow)}</ul> : null}
            </div>
          ) : null}
        </div>
      )}

      <ProjectCreateDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(project) => void handleCreated(project)}
      />
    </section>
  )
}
