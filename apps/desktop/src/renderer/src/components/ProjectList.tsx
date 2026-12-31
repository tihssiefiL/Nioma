import { useEffect, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { activeProjectIdAtom, addProjectAtom, projectsAtom, refreshProjectsAtom } from '../atoms/project-atoms'
import { createProjectSessionAtom, activeSessionIdAtom, sessionsAtom } from '../atoms/session-atoms'
import { sessionIndicatorAtom, sessionStatusStyleAtom } from '../atoms/session-status-atoms'
import type { ProjectInfo } from '@nioma/protocol'
import { sessionScopeOf } from '@nioma/protocol'
import { Menu, confirm, notify } from '../ui'
import { useDismissLayer } from '../ui/hooks'
import { ActionMenuIcon, ArchiveIcon, ChevronRightIcon, FolderIcon, PencilIcon, TrashIcon, UnarchiveIcon } from '../ui/icons'
import { formatIpcError } from '../lib/ipc-error'
import { fileManagerLabel } from '../lib/file-manager'
import { CreatePopover } from './CreatePopover'
import { ProjectCreateDialog } from './ProjectCreateDialog'
import { RenameDialog } from './RenameDialog'
import { WorkspaceRebindDialog } from './WorkspaceRebindDialog'
import { ArchiveNotice, type ArchiveNoticeData } from './ArchiveNotice'
import { pickActiveProject, splitProjects } from '../lib/project-groups'
import { resolveRestoredProject } from '../lib/startup-restore'
import { selectionMemoryAtom } from '../atoms/selection-atoms'
import { deriveProjectIndicators, mergeProjectIndicators } from '../lib/project-status'
import { SESSION_STATUS_HINTS, SESSION_STATUS_LABELS } from '../lib/session-status'
import { terminalMetaAtom, terminalTabsAtom } from '../atoms/terminal-atoms'
import { createTerminalTab } from '../lib/terminal-manager'

function PlusIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  )
}

function TerminalIcon(): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m7 9 3 3-3 3" />
      <path d="M13 15h4" />
    </svg>
  )
}

export function ProjectList(): React.JSX.Element {
  const projects = useAtomValue(projectsAtom)
  const activeId = useAtomValue(activeProjectIdAtom)
  const setActiveId = useSetAtom(activeProjectIdAtom)
  const refreshProjects = useSetAtom(refreshProjectsAtom)
  const importProject = useSetAtom(addProjectAtom)
  const createProjectSession = useSetAtom(createProjectSessionAtom)
  const selectionMemory = useAtomValue(selectionMemoryAtom)
  const [archiveView, setArchiveView] = useState(false)
  /** 刚发生的归档操作，在列表顶部留一条说明（与会话面板同一套）。 */
  const [archiveNotice, setArchiveNotice] = useState<ArchiveNoticeData | null>(null)
  /** 「创建空白项目」对话框：与「从已有文件夹创建」并列的另一个新建入口。 */
  const [createOpen, setCreateOpen] = useState(false)
  /** 正在改名的项目；null 表示对话框关着。 */
  const [renaming, setRenaming] = useState<ProjectInfo | null>(null)
  /** 待重新绑定工作区的项目；null 表示对话框关着。 */
  const [rebinding, setRebinding] = useState<ProjectInfo | null>(null)
  // 会话指示器本来就是全局派生的（后台会话的缓存持续更新），这里只是把同一份
  // 状态按项目汇总一层：切走项目后「执行中 / 待回复」依然在项目行上可见。
  const sessions = useAtomValue(sessionsAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const activeSession = sessions.find((item) => item.id === activeSessionId) ?? null
  /** 通用助手会话：隐藏依赖项目的项目行终端入口。 */
  const generalSessionActive =
    activeSession?.mode === 'agent' && sessionScopeOf(activeSession) === 'general'
  const indicators = useAtomValue(sessionIndicatorAtom)
  const statusStyle = useAtomValue(sessionStatusStyleAtom)
  const projectIndicators = deriveProjectIndicators(sessions, indicators)
  const terminalMeta = useAtomValue(terminalMetaAtom)
  const terminalTabs = useAtomValue(terminalTabsAtom)

  useEffect(() => {
    void refreshProjects()
  }, [refreshProjects])

  // 手机端改名：主进程会把更新后的项目推过来，重拉列表让侧栏文字立刻跟着换。
  useEffect(
    () => window.nioma.projects.onRenamed(() => void refreshProjects()),
    [refreshProjects],
  )

  const { recent, archived: archivedList } = splitProjects(projects)
  // 归档入口在底部常驻，所以组内项目的最高优先级状态就标在那个入口上：归档只是
  // 收起来，不能把「执行中 / 待回复」一起藏进看不见的视图里。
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
  // 优先恢复上次看的项目（见 lib/startup-restore）：只有“当前没有有效项目”时才
  // 走这条回落路径，用户自己点过的选择不会被记忆抢回去。
  useEffect(() => {
    if (activeId && projects.some((project) => project.id === activeId)) return
    setActiveId(
      resolveRestoredProject(selectionMemory, projects) ?? pickActiveProject(projects)?.id ?? null,
    )
  }, [activeId, projects, selectionMemory, setActiveId])

  // 归档列表是一个独立视图（铺满整个项目区），不再在最近列表尾巴上展开。
  // 只在“当前项目换了”时同步：打开一个归档项目就切进去，否则高亮的那一行在
  // 最近列表里根本不存在；反之，归档当前项目本身不会把人从最近列表拽走。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    setArchiveView(activeId !== null && archivedList.some((project) => project.id === activeId))
  }, [activeId])

  // 归档视图可以用 Esc 返回。走共用的层级栈：弹窗 / 菜单开着时它们在上面，
  // Esc 先关它们；只有在归档视图本身是最上层时才会退回去。
  useDismissLayer(archiveView, () => setArchiveView(false))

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

  /** 归档 / 取消归档：可逆、无二次确认，只把行在最近列表与归档视图之间搬家。
   *  目录授权、目录监听和会话历史都不受影响。 */
  async function toggleArchive(project: ProjectInfo, archived: boolean): Promise<void> {
    try {
      await window.nioma.projects.setArchived(project.id, archived)
      await refreshProjects()
      // 归档只是把行收起来，不是关掉项目：留在原视图，靠顶部提示告知去向。
      setArchiveNotice({ id: project.id, title: project.name, archived, at: Date.now() })
    } catch (cause) {
      console.error(cause)
    }
  }

  /** 提示里的「撤销」：把刚归档的项目放回最近列表。 */
  async function undoArchive(target: ArchiveNoticeData): Promise<void> {
    const project = projects.find((item) => item.id === target.id)
    if (!project) return
    await toggleArchive(project, false)
  }

  /** 项目还有需要确认结束的终端任务时，由主进程的定向确认统一询问一次。 */
  function hasActiveTerminal(projectId: string): boolean {
    return (terminalTabs[projectId] ?? []).some((id) => {
      const meta = terminalMeta[id]
      return meta !== undefined &&
        (meta.state === 'starting' || meta.state === 'running' || meta.state === 'closing')
    })
  }

  async function remove(project: ProjectInfo): Promise<void> {
    if (!hasActiveTerminal(project.id)) {
      const ok = await confirm({
        title: '移除项目？',
        content: `「${project.name}」只是从项目列表移除；磁盘上的目录和文件都不会被删除，之后可以重新添加。注意它的会话也会从列表消失——只想收起侧栏请用「归档」。`,
        okText: '移除',
        tone: 'danger',
      })
      if (!ok) return
    }
    try {
      const result = await window.nioma.projects.remove(project.id)
      if (!result.removed) {
        if (result.failed > 0) {
          notify.warn({
            title: '项目未移除',
            description: `已结束 ${result.released} 个终端，仍有 ${result.failed} 个未能确认结束。请在终端面板重试后再移除。`,
          })
        }
        return
      }
      await refreshProjects()
      if (activeId === project.id) setActiveId(null)
    } catch (cause) {
      console.error(cause)
    }
  }

  /** 项目行加号：始终显式指定该项目创建项目会话，不回退到首个/当前项目。 */
  async function newSessionIn(project: ProjectInfo): Promise<void> {
    await createProjectSession(project.id)
  }

  async function grantWrite(project: ProjectInfo): Promise<void> {
    const ok = await confirm({
      title: '将项目工作区升级为读写授权？',
      tone: 'warn',
      okText: '授予读写',
      content: '授予读写后，Agent、文件导入、Git 写入与插件复制可以修改该项目目录。',
    })
    if (!ok) return
    try {
      await window.nioma.projects.rebindWorkspace(project.id, { useOriginal: true, mode: 'write' })
      await refreshProjects()
      notify.success({ title: '已授予工作区读写权限' })
    } catch (cause) {
      notify.error({ title: '授权失败', description: formatIpcError(cause) })
    }
  }

  function renderRow(project: ProjectInfo): React.JSX.Element {
    const archived = project.archived === true
    const pendingWorkspace = project.workspaceBinding?.status === 'requires-rebind'
    const readOnlyWorkspace =
      project.workspaceBinding?.status === 'active' && project.workspaceBinding?.rootMode === 'read'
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
          title={status && statusText ? `${project.name} · ${statusText} · ${SESSION_STATUS_HINTS[status]}` : project.name}
        >
          {status && statusStyle === 'tag' ? (
            <span className="session-head">
              <span className="session-title">{project.name}</span>
              <span className={`session-tag is-${status}`}>{statusText}</span>
            </span>
          ) : (
            <>
              {project.name}
              {pendingWorkspace ? (
                <span className="project-rebind-badge" title="工作区待重新绑定/授权">
                  待授权
                </span>
              ) : null}
            </>
          )}
        </button>
        <Menu
          label={`项目更多操作：${project.name}`}
          openOnHover
          side="right"
          triggerClassName="row-more"
          triggerContent={<ActionMenuIcon />}
          items={[
            { id: 'new', label: '新建项目会话', icon: <PlusIcon />, onSelect: () => void newSessionIn(project) },
            ...(pendingWorkspace
              ? [{
                  id: 'rebind',
                  label: '重新绑定工作区…',
                  onSelect: () => setRebinding(project),
                }]
              : []),
            ...(readOnlyWorkspace
              ? [{
                  id: 'grant-write',
                  label: '授予工作区读写权限…',
                  onSelect: () => void grantWrite(project),
                }]
              : []),
            ...(generalSessionActive || pendingWorkspace ? [] : [{
              id: 'terminal', label: '打开项目终端', icon: <TerminalIcon />,
              onSelect: () => void createTerminalTab(project.id),
            }]),
            { id: 'folder', label: fileManagerLabel('dir'), icon: <FolderIcon />, onSelect: () => void revealInFileManager(project) },
            { id: 'rename', label: '重命名', icon: <PencilIcon />, onSelect: () => setRenaming(project) },
            {
              id: 'archive', label: archived ? '取消归档' : '归档',
              icon: archived ? <UnarchiveIcon /> : <ArchiveIcon />,
              onSelect: () => void toggleArchive(project, !archived),
            },
            {
              id: 'remove', label: '移除项目', icon: <TrashIcon />, danger: true,
              onSelect: () => void remove(project),
            },
          ]}
        />
      </li>
    )
  }

  return (
    <section className="projects">
      <header className="projects-header">
        <span>项目</span>
        <CreatePopover
          label="新建项目"
          triggerClassName="projects-add"
          triggerContent={<span aria-hidden="true">＋</span>}
          items={[
            {
              id: 'blank',
              label: '创建空白项目',
              description: '在默认位置新建一个空项目目录',
              onSelect: () => setCreateOpen(true),
            },
            {
              id: 'folder',
              label: '从已有文件夹创建',
              description: '选择本地已有文件夹并导入为项目',
              onSelect: () => void addFromFolder(),
            },
          ]}
        />
      </header>

      <ArchiveNotice
        notice={archiveNotice}
        onDismiss={() => setArchiveNotice(null)}
        onUndo={(target) => void undoArchive(target)}
      />

      {archiveView ? (
        <>
          {/* 归档视图：头部一行返回 + 计数，下面铺满整个项目区。 */}
          <div className="archive-view-head">
            <button
              type="button"
              className="ghost archive-view-back"
              title="返回最近列表 (Esc)"
              onClick={() => setArchiveView(false)}
            >
              ← 返回
            </button>
            <span className="muted archive-view-count">已归档项目 · {archivedList.length}</span>
          </div>
          <div className="list-groups">
            {archivedList.length === 0 ? (
              <p className="muted projects-empty">暂无已归档项目。</p>
            ) : (
              <ul className="project-list">{archivedList.map(renderRow)}</ul>
            )}
          </div>
        </>
      ) : projects.length === 0 ? (
        <p className="muted projects-empty">
          还没有项目，点 ＋ 创建空白项目或从已有文件夹创建。
        </p>
      ) : (
        <div className="list-groups">
          {recent.length === 0 ? (
            <p className="muted projects-empty">
              最近列表是空的，项目都收在下方「已归档项目」里。
            </p>
          ) : (
            <ul className="project-list">{recent.map(renderRow)}</ul>
          )}
        </div>
      )}

      {/* 归档入口吸底：项目再多也不用往下翻去找它。有归档才显示。 */}
      {!archiveView && archivedList.length > 0 ? (
        <button type="button" className="archive-entry" onClick={() => setArchiveView(true)}>
          <ChevronRightIcon />
          <span>已归档项目 · {archivedList.length}</span>
          {archivedIndicator && statusStyle !== 'off' ? (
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
      ) : null}

      <ProjectCreateDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(project) => void handleCreated(project)}
      />
      <WorkspaceRebindDialog
        open={rebinding !== null}
        project={rebinding}
        onClose={() => setRebinding(null)}
        onDone={() => void refreshProjects()}
      />
      <RenameDialog
        open={renaming !== null}
        title="重命名项目"
        description="名称会显示在侧边栏与手机端；目录、授权与会话都不变。"
        label="项目名称"
        initialValue={renaming?.name ?? ''}
        onClose={() => setRenaming(null)}
        onRename={async (value) => {
          if (!renaming) return
          await window.nioma.projects.rename(renaming.id, value)
          await refreshProjects()
        }}
      />
    </section>
  )
}
