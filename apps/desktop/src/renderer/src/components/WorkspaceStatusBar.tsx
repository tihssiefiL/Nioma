import { useMemo } from 'react'
import { useAtomValue } from 'jotai'
import { modeAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import {
  projectTabs,
  terminalActiveAtom,
  terminalExpandedAtom,
  terminalMetaAtom,
  terminalTabsAtom,
} from '../atoms/terminal-atoms'
import {
  createTerminalTab,
  focusTerminal,
  selectTerminalTab,
  setTerminalExpanded,
} from '../lib/terminal-manager'
import { GitStatusBar } from './GitStatusBar'
import { Button } from '../ui'

/**
 * 底部状态栏：Git 区域作为可选左侧内容，终端入口独立在右侧。
 *
 * 非 Git 项目、尚无快照或 Git 查询失败时左侧为空（GitStatusBar 返回 null），
 * 终端入口仍常驻；Chat、设置、无项目时不显示终端按钮。
 */
export function WorkspaceStatusBar(): React.JSX.Element {
  const mode = useAtomValue(modeAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const meta = useAtomValue(terminalMetaAtom)
  const tabsMap = useAtomValue(terminalTabsAtom)
  const activeMap = useAtomValue(terminalActiveAtom)
  const expandedMap = useAtomValue(terminalExpandedAtom)

  const tabs = useMemo(() => projectTabs(meta, tabsMap, projectId), [meta, tabsMap, projectId])
  const showTerminal = mode === 'agent' && Boolean(projectId)
  const alive = tabs.filter(
    (tab) => tab.state === 'starting' || tab.state === 'running' || tab.state === 'closing',
  ).length
  const hasCleanupIssue = tabs.some(
    (tab) => tab.state === 'closing' && tab.detail?.includes('未能确认'),
  )

  function onTerminalClick(): void {
    if (!projectId) return
    if (tabs.length === 0) {
      void createTerminalTab(projectId)
      return
    }
    const activeId = activeMap[projectId] ?? tabs.at(-1)?.id ?? null
    if (!expandedMap[projectId]) {
      setTerminalExpanded(projectId, true)
      if (activeId) selectTerminalTab(projectId, activeId)
    } else if (activeId) {
      focusTerminal(activeId)
    }
  }

  return (
    <div className="workspace-statusbar">
      <GitStatusBar />
      <span className="workspace-statusbar-spacer" />
      {showTerminal ? (
        <Button
          variant="ghost"
          className={`workspace-statusbar-terminal${hasCleanupIssue ? ' is-warning' : ''}`}
          aria-label={hasCleanupIssue ? `终端 ${alive}，有未能确认结束的进程` : `终端 ${alive}`}
          title={
            hasCleanupIssue
              ? '有终端未能确认结束，请在终端面板中重试'
              : tabs.length === 0
                ? '打开项目终端'
                : '展开或聚焦项目终端'
          }
          onClick={onTerminalClick}
        >
          {hasCleanupIssue ? <span className="terminal-warning-dot" aria-hidden="true" /> : null}
          <span>终端</span>
          <span className="workspace-statusbar-count">{alive}</span>
        </Button>
      ) : null}
    </div>
  )
}
