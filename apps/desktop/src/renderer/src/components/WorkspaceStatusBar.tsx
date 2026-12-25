import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { GitBranches, GitStatus, SidePanelTab } from '@nioma/protocol'
import { sessionScopeOf } from '@nioma/protocol'
import { gitTargetsAtom, gitBusyProjectAtom, gitPageAtom, gitShortcutAtom, repoStatusAtom, type GitShortcut } from '../atoms/git-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { activePreviewIdAtom, clearActivePreviewAtom } from '../atoms/preview-atoms'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { sidePanelCollapsedAtom, sidePanelTabAtom } from '../atoms/ui-atoms'
import { Button, Menu, Tooltip } from '../ui'
import { version } from '../../../../package.json'
import { appViewAtom, settingsSectionAtom } from '../atoms/app-view-atoms'
import { checkUpdateOnOpenAtom } from '../atoms/update-atoms'
import { ServiceMenu } from './ServiceMenu'
import { FolderIcon } from '../ui/icons'
import {
  projectTabs,
  terminalActiveAtom,
  terminalExpandedAtom,
  terminalMetaAtom,
  terminalTabsAtom,
} from '../atoms/terminal-atoms'
import {
  createTerminalTab,
  selectTerminalTab,
  setTerminalExpanded,
} from '../lib/terminal-manager'

/** 终端快捷入口状态（底部状态栏的终端按钮使用）。 */
interface TerminalShortcutState {
  visible: boolean
  busy: boolean
  count: number
  /** 存在未能确认结束的终端时显示提示点。 */
  warning?: boolean
  toggle: () => void
}

const shortcuts = [
  { id: 'files', label: '文件', path: '' },
  { id: 'changes', label: '会话改动', path: 'M5 3h10l4 4v14H5z M8 10h6m-3-3v6m-3 4h7' },
  { id: 'memory', label: '记忆', path: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14' },
  { id: 'todos', label: '待办', path: 'M3 6l2 2 4-5M12 6h9M3 16l2 2 4-5m3 3h9' },
  { id: 'terminal', label: '终端', path: 'M4 5l7 7-7 7m9-1h7' },
  {
    id: 'shell', label: '执行记录',
    path: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4M7 7h8m-8 4h4m-4 4h1 M22 17a5 5 0 1 1-10 0 5 5 0 1 1 10 0 M17 14.5V17l1.5 1',
  },
  { id: 'page', label: '页面', path: 'M3 4h18v16H3zM3 9h18M6 6.5h.5m3 0h.5' },
] as const

function PanelShortcuts({ session, active, toggle, terminal }: {
  terminal?: TerminalShortcutState
  session: string | null
  active: SidePanelTab | null
  toggle: (tab: SidePanelTab) => void
}) {
  const chat = useAtomValue(modeAtom) === 'chat'
  const [pending, setPending] = useState(0)
  const [running, setRunning] = useState(0)
  useEffect(() => {
    if (!session) return
    const { todos } = window.nioma.session
    let disposed = false
    let version = 0
    const loadTodos = () => {
      const seq = ++version
      void todos.list(session).then((items) => {
        if (!disposed && seq === version) setPending(items.filter((item) => !item.done).length)
      }).catch(() => {})
    }
    const offTodos = todos.onChanged((notice) => {
      if (notice.sessionId === session) loadTodos()
    })
    loadTodos()
    return () => {
      disposed = true
      offTodos()
    }
  }, [session])

  useEffect(() => {
    if (!session || chat) return
    const { shell } = window.nioma
    let disposed = false
    // 只跟踪运行中的命令 ID，输出分片不触发状态栏更新。订阅期间的结束事件优先于旧快照。
    const live = new Set<string>()
    const ended = new Set<string>()
    let loading = true
    const offShell = shell.onCommand((push) => {
      if (push.sessionId !== session || push.kind === 'chunk') return
      if (push.kind === 'start') live.add(push.entry.id)
      else {
        live.delete(push.entry.id)
        if (loading) ended.add(push.entry.id)
      }
      setRunning(live.size)
    })
    void shell.history(session).then(({ entries }) => {
      if (disposed) return
      for (const entry of entries) {
        if (entry.status === 'running' && !ended.has(entry.id)) live.add(entry.id)
      }
      setRunning(live.size)
    }).catch(() => {}).finally(() => {
      loading = false
      ended.clear()
    })
    return () => {
      disposed = true
      offShell()
    }
  }, [session, chat])

  return <nav className="workspace-shortcuts" aria-label="侧栏快捷入口">
    {shortcuts.map(({ id, label, path }) => {
      if (chat && id === 'shell') return null
      if (!chat && id === 'memory') return null
      if (id === 'terminal' && !terminal) return null
      const hint = id === 'terminal' && terminal
        ? (terminal.visible ? '收起终端' : terminal.count ? `展开终端 · ${terminal.count} 个标签` : '打开终端')
        : id === 'todos' && pending ? `待办 · ${pending} 项未完成`
        : id === 'shell' && running ? `执行记录 · ${running} 条执行中` : label
      return <Tooltip key={id} label={hint}>
        <Button variant="ghost" data-shortcut={id} aria-label={label} aria-description={hint !== label ? hint : undefined}
          aria-pressed={id === 'terminal' ? terminal?.visible : active === id}
          disabled={id === 'terminal' && terminal?.busy}
          onClick={() => id === 'terminal' ? terminal?.toggle() : toggle(id)}>
          {id === 'files' ? <FolderIcon /> : (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={path} pathLength="1" />
            </svg>
          )}
          {id === 'todos' && pending > 0 && <span className="workspace-pending">{pending}</span>}
          {id === 'shell' && running > 0 && <span className="shell-running-dot" aria-hidden="true" />}
          {id === 'terminal' && terminal?.warning && (
            <span className="terminal-warning-dot" aria-label="有终端未能确认结束" />
          )}
        </Button>
      </Tooltip>
    })}
  </nav>
}

function GitControls({ project, status, active, open }: {
  project: string
  status: GitStatus
  active: boolean
  open: (target: GitShortcut) => void
}) {
  const { repo, files, counts } = status
  const busy = useAtomValue(gitBusyProjectAtom) === project
  const [branches, setBranches] = useState<GitBranches | null>(null)
  const [failed, setFailed] = useState(false)
  const request = useRef(0)
  function loadBranches() {
    const seq = ++request.current
    setFailed(false)
    setBranches(null)
    void window.nioma.git.branches(project).then((refs) => {
      if (seq === request.current) setBranches(refs)
    }).catch(() => { if (seq === request.current) setFailed(true) })
  }
  const conflict = files.find((file) => file.state === 'conflicted')
  const branch = repo.branch ?? 'detached HEAD'
  return <div className="workspace-git">
    <Menu label="切换 Git 分支" align="start" triggerTitle={`切换分支 · ${branch}`}
      triggerClassName="workspace-branch" triggerContent={<><span aria-hidden="true">⑂</span><strong>{branch}</strong></>}
      onOpen={loadBranches} disabled={busy}
      items={[
        { id: 'branches', label: '管理分支…', onSelect: () => open({ kind: 'branches' }) },
        ...(branches ? branches.local.map((item) => ({
          id: 'branch:' + item.name, label: (item.current ? '✓ ' : '') + item.name, disabled: item.current,
          onSelect: () => open({ kind: 'checkout', branch: item.name }),
        })) : [{ id: 'loading', label: failed ? '读取分支失败' : '正在读取分支…', disabled: true, onSelect: () => {} }]),
      ]}
    />
    <Tooltip label={active ? '收起 Git 面板' : '打开 Git 工作区 · Ctrl/⌘ Shift G'}>
      <Button variant="ghost" aria-label={active ? '收起 Git 面板' : '打开 Git 面板'} aria-pressed={active} disabled={busy}
        onClick={() => open({ kind: 'workspace' })}>
        {files.length ? files.length + ' 个改动' : '工作区干净'}
      </Button>
    </Tooltip>
    {conflict && <Button variant="ghost" className="git-del" disabled={busy}
      onClick={() => open({ kind: 'conflict', path: conflict.path })}>{counts.conflicted} 个冲突</Button>}
    {repo.operation && <span>{repo.operation}</span>}
    <Menu label="Git 同步" align="start" disabled={busy} triggerTitle={repo.upstream || 'Git 同步'}
      triggerContent={repo.upstream ? `↑ ${repo.ahead} ↓ ${repo.behind}` : '同步'}
      items={[
        { id: 'fetch', label: '获取', onSelect: () => open({ kind: 'fetch' }) },
        { id: 'pull', label: '拉取', disabled: !repo.upstream, hint: '当前分支没有上游', onSelect: () => open({ kind: 'pull' }) },
        { id: 'push', label: '推送', disabled: !repo.hasRemote || repo.detached,
          hint: repo.detached ? '请先切换到分支' : '仓库没有配置远端', onSelect: () => open({ kind: 'push' }) },
        { id: 'refresh', label: '刷新', onSelect: () => open({ kind: 'refresh' }) },
      ]}
    />
  </div>
}

export function WorkspaceStatusBar() {
  const project = useAtomValue(activeProjectIdAtom)
  const session = useAtomValue(activeSessionIdAtom)
  const mode = useAtomValue(modeAtom)
  const sessions = useAtomValue(sessionsAtom)
  const activeSession = sessions.find((item) => item.id === session) ?? null
  /** 通用助手会话：不显示 Git 工作区与项目终端入口。 */
  const generalAgent =
    activeSession?.mode === 'agent' && sessionScopeOf(activeSession) === 'general'
  const targets = useAtomValue(gitTargetsAtom)
  const repository = project && (targets[project] ?? project)
  const [snapshot, setSnapshot] = useAtom(repoStatusAtom)
  const [tab, setTab] = useAtom(sidePanelTabAtom)
  const [collapsed, setCollapsed] = useAtom(sidePanelCollapsedAtom)
  const preview = useAtomValue(activePreviewIdAtom)
  const clearPreview = useSetAtom(clearActivePreviewAtom)
  const setShortcut = useSetAtom(gitShortcutAtom)
  const gitPage = useAtomValue(gitPageAtom)
  const terminalMeta = useAtomValue(terminalMetaAtom)
  const terminalTabsMap = useAtomValue(terminalTabsAtom)
  const terminalActive = useAtomValue(terminalActiveAtom)
  const terminalExpandedMap = useAtomValue(terminalExpandedAtom)
  const active = collapsed || preview ? null : tab
  const projectTerminalTabs = useMemo(
    () => projectTabs(terminalMeta, terminalTabsMap, project),
    [terminalMeta, terminalTabsMap, project],
  )
  const terminalAlive = projectTerminalTabs.filter(
    (item) => item.state === 'starting' || item.state === 'running' || item.state === 'closing',
  ).length
  const terminalExpanded = project ? terminalExpandedMap[project] === true : false
  const terminalWarning = projectTerminalTabs.some(
    (item) => item.state === 'closing' && item.detail?.includes('未能确认'),
  )
  const terminalShortcut: TerminalShortcutState | undefined =
    mode === 'agent' && project && !generalAgent
      ? {
          visible: terminalExpanded,
          busy: false,
          count: terminalAlive,
          warning: terminalWarning,
          toggle: () => {
            if (!project) return
            if (projectTerminalTabs.length === 0) {
              void createTerminalTab(project)
              return
            }
            if (terminalExpanded) {
              setTerminalExpanded(project, false)
              return
            }
            setTerminalExpanded(project, true)
            const activeTabId = terminalActive[project] ?? projectTerminalTabs.at(-1)?.id ?? null
            if (activeTabId) selectTerminalTab(project, activeTabId)
          },
        }
      : undefined
  const show = useCallback((next: SidePanelTab) => {
    clearPreview()
    setCollapsed(false)
    setTab(next)
  }, [clearPreview, setCollapsed, setTab])
  useEffect(() => {
    if (!project || mode !== 'agent' || generalAgent) return
    let timer: number | undefined
    let version = 0
    function refresh() {
      if (!repository) return
      const seq = ++version
      void window.nioma.git.status(repository).then((status) => {
        if (seq === version) setSnapshot({ project: repository, status })
      }).catch(() => { if (seq === version) setSnapshot(null) })
    }
    function key(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'g' &&
          !event.defaultPrevented && !document.querySelector('[aria-modal="true"]') &&
          !document.activeElement?.closest('.terminal-dock')) {
        event.preventDefault()
        show('git')
      }
    }
    const off = window.nioma.files.onChanged((notice) => {
      if (notice.projectId !== project) return
      window.clearTimeout(timer)
      timer = window.setTimeout(refresh, 450)
    })
    refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('keydown', key)
    return () => {
      version++
      off()
      window.clearTimeout(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('keydown', key)
    }
  }, [project, repository, mode, show, setSnapshot, generalAgent])
  // 面板在仓库信息返回前关闭时，丢弃本次请求，避免下次进入 Git 时执行。
  useEffect(() => {
    if (active !== 'git' || mode !== 'agent' || generalAgent) setShortcut(null)
  }, [active, mode, setShortcut, generalAgent])
  useEffect(() => () => setShortcut(null), [project, setShortcut])
  const workspaceOpen = active === 'git' && gitPage === '工作区'
  return <div className="git-statusbar">
    {mode === 'agent' && !generalAgent && repository && snapshot?.project === repository && snapshot.status.repo.isRepo && (
      <GitControls key={repository} project={repository} status={snapshot.status} active={workspaceOpen}
        open={(target) => {
          if (target.kind === 'workspace' && workspaceOpen) {
            setCollapsed(true)
            return
          }
          setShortcut({ project: repository, target })
          show('git')
        }} />
    )}
    <PanelShortcuts terminal={terminalShortcut} key={session} session={session} active={active}
      toggle={(next) => active === next ? setCollapsed(true) : show(next)} />
    <ServiceMenu />
    <VersionButton />
  </div>
}

function VersionButton(): React.JSX.Element {
  const setView = useSetAtom(appViewAtom)
  const setSection = useSetAtom(settingsSectionAtom)
  const requestCheck = useSetAtom(checkUpdateOnOpenAtom)
  return (
    <div className="workspace-version">
      <Tooltip label="查看更新">
        <Button
          variant="ghost"
          aria-label={`Nioma v${version}，查看更新`}
          onClick={() => {
            requestCheck(true)
            setSection('about')
            setView('settings')
          }}
        >
          v{version}
        </Button>
      </Tooltip>
    </div>
  )
}
