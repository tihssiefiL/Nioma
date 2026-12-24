import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  clampSelectionQuoteText,
  TERMINAL_DEFAULT_HEIGHT,
  TERMINAL_LIMITS,
  TERMINAL_MAX_HEIGHT,
  TERMINAL_MIN_HEIGHT,
  TERMINAL_RESERVED_TOP,
} from '@nioma/protocol'
import type { TerminalProfile, TerminalProfilesResult } from '@nioma/protocol'
import { sessionScopeOf } from '@nioma/protocol'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { addSessionQuoteDraftAtom } from '../atoms/quote-drafts'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import {
  projectTabs,
  terminalActiveAtom,
  terminalExpandedAtom,
  terminalHeightAtom,
  terminalMaximizedAtom,
  terminalMetaAtom,
  terminalSearchRequestAtom,
  terminalTabsAtom,
  type TerminalTabMeta,
} from '../atoms/terminal-atoms'
import {
  attachTerminal,
  clearTerminalScrollback,
  clearTerminalSearch,
  closeTerminalTab,
  createTerminalTab,
  detachTerminal,
  focusTerminal,
  pasteFromClipboard,
  renameTerminalTab,
  retryCloseTerminal,
  searchNext,
  searchPrevious,
  selectTerminalTab,
  setTerminalExpanded,
  setTerminalHeight,
  setTerminalMaximized,
  subscribeTerminalSelection,
  syncProjectTerminals,
  terminalManagerHeightMax,
  terminalSelectionText,
} from '../lib/terminal-manager'
import { useBlockingOverlay } from '../ui/hooks'
import { Button, Input, Menu, Tooltip, confirm, notify } from '../ui'
import { ResizeHandle } from './ResizeHandle'

const STATE_BADGE: Record<TerminalTabMeta['state'], string> = {
  reserved: '等待中',
  starting: '启动中',
  running: '',
  closing: '正在结束',
  exited: '已退出',
  failed: '不可用',
}

/** 当前可见容器：挂接给 terminal-manager，卸载/切换时只解除挂接并停放。 */
function TerminalHost({ id, active }: { id: string; active: boolean }): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const host = hostRef.current
    if (!active || !host) return
    attachTerminal(id, host)
    return () => {
      detachTerminal(id)
    }
  }, [id, active])
  return <div className="terminal-host" ref={hostRef} />
}

/** 底部终端面板：标签条、搜索、双击重命名、最大化与可拖动高度。 */
export function TerminalDock(): React.JSX.Element | null {
  const mode = useAtomValue(modeAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const projects = useAtomValue(projectsAtom)
  const meta = useAtomValue(terminalMetaAtom)
  const tabsMap = useAtomValue(terminalTabsAtom)
  const activeMap = useAtomValue(terminalActiveAtom)
  const expandedMap = useAtomValue(terminalExpandedAtom)
  const maximized = useAtomValue(terminalMaximizedAtom)
  const storedHeight = useAtomValue(terminalHeightAtom)
  const searchRequest = useAtomValue(terminalSearchRequestAtom)

  const [profiles, setProfiles] = useState<TerminalProfilesResult | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [viewportHeight, setViewportHeight] = useState(() =>
    typeof window === 'undefined' ? 800 : window.innerHeight,
  )
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const activeSession = sessions.find((item) => item.id === activeSessionId) ?? null
  /** 通用助手会话（不绑项目）：隐藏项目终端。 */
  const generalActive =
    activeSession?.mode === 'agent' && sessionScopeOf(activeSession) === 'general'
  const addQuoteDraft = useSetAtom(addSessionQuoteDraftAtom)
  // 选区变化时重绘“引用选中文本”的可用状态（xterm 的选区是命令式状态）。
  const [, setSelectionTick] = useState(0)

  const project = projects.find((item) => item.id === projectId) ?? null
  const tabs = useMemo(() => projectTabs(meta, tabsMap, projectId), [meta, tabsMap, projectId])
  const activeId = projectId ? (activeMap[projectId] ?? tabs.at(-1)?.id ?? null) : null
  const activeMeta = activeId ? (meta[activeId] ?? null) : null
  const expanded = projectId ? expandedMap[projectId] === true : false
  const closingUnconfirmed = activeMeta?.state === 'closing' && activeMeta.detail?.includes('未能确认')

  // 最大化时显式隐藏右栏原生页面视图（它永远绘制在 DOM 之上）。
  useBlockingOverlay(expanded && maximized)

  useEffect(() => {
    if (!projectId || mode !== 'agent' || generalActive) return
    void syncProjectTerminals(projectId)
    void window.nioma.terminal
      .profiles()
      .then(setProfiles)
      .catch(() => undefined)
  }, [projectId, mode, generalActive])

  useEffect(() => {
    const onResize = (): void => setViewportHeight(window.innerHeight)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Esc 关闭搜索并还焦到终端；搜索框自身处理 Enter / Shift+Enter。
  useEffect(() => {
    if (!searchOpen) return
    const input = searchInputRef.current
    input?.focus()
  }, [searchOpen])

  // 快捷键（Cmd+F / Ctrl+Shift+F）请求打开当前标签的搜索框。
  useEffect(() => {
    if (!searchRequest) return
    if (searchRequest.id !== activeId) return
    setSearchOpen(true)
  }, [searchRequest, activeId])

  // 订阅当前标签的选区变化，供「引用选中文本到对话」菜单项启用/禁用。
  useEffect(() => {
    if (!activeId) return
    return subscribeTerminalSelection(activeId, () => setSelectionTick((tick) => tick + 1))
  }, [activeId])

  const clampHeight = useCallback(
    (value: number): number => {
      const max = terminalManagerHeightMax(viewportHeight)
      return Math.min(Math.max(Math.round(value), TERMINAL_MIN_HEIGHT), max)
    },
    [viewportHeight],
  )
  const dockHeight = clampHeight(
    Math.min(storedHeight, Math.min(TERMINAL_MAX_HEIGHT, viewportHeight - TERMINAL_RESERVED_TOP - 34)),
  )

  if (mode !== 'agent' || !projectId || generalActive) return null

  function beginRename(tab: TerminalTabMeta): void {
    setRenamingId(tab.id)
    setRenameDraft(tab.name)
  }

  function commitRename(tabId: string): void {
    renameTerminalTab(tabId, renameDraft)
    setRenamingId(null)
  }

  /**
   * 引用终端里选中的可见文本：先预览，再作为引用草稿加入当前项目的普通 Agent 会话。
   * 只取用户主动选中的文本，不转录整段终端。
   */
  async function quoteSelection(): Promise<void> {
    if (!activeId || !activeMeta) return
    const raw = terminalSelectionText(activeId)
    if (!raw.trim()) {
      notify.info({ title: '没有选中的文本', description: '请先在终端里拖选要引用的内容' })
      return
    }
    const { text, truncated } = clampSelectionQuoteText(raw)
    const projectName = projects.find((item) => item.id === activeMeta.projectId)?.name ?? '项目'
    const confirmed = await confirm({
      title: '引用终端选区到对话？',
      content: (
        <div className="terminal-paste-preview">
          <p>
            目标：{projectName} / {activeMeta.name}
            {truncated ? ' · 选区较长，只引用前 2000 字符' : ''}
          </p>
          <pre>{text}</pre>
        </div>
      ),
      okText: '添加到引用',
    })
    if (!confirmed) return
    const session = sessions.find((item) => item.id === activeSessionId) ?? null
    if (
      !session ||
      session.mode !== 'agent' ||
      session.projectId !== activeMeta.projectId ||
      session.flow === 'analysis'
    ) {
      notify.warn({
        title: '无法添加引用',
        description: '请先切换到该项目的普通 Agent 会话（需求分析会话不支持）再引用。',
      })
      return
    }
    const result = addQuoteDraft({ text, source: 'terminal' })
    if (result === 'added') notify.success({ title: '已加入引用草稿' })
    else if (result === 'duplicate') notify.info({ title: '这段文本已经在引用草稿里' })
    else if (result === 'limit') {
      notify.warn({ title: '引用数量已达上限', description: '每轮最多引用 6 段，请先移除旧的引用' })
    } else if (result === 'no-session') {
      notify.warn({ title: '无法添加引用', description: '当前没有选中的会话' })
    } else if (result === 'empty') {
      notify.info({ title: '没有可引用的文本' })
    }
  }

  function closeSearch(): void {
    setSearchOpen(false)
    setSearchQuery('')
    if (activeId) {
      clearTerminalSearch(activeId)
      focusTerminal(activeId)
    }
  }

  function profileItems(): Array<{
    id: string
    label: string
    hint?: string
    disabled?: boolean
    onSelect: () => void
  }> {
    // 「登录 Shell」与「跟随系统默认」是同一个东西：菜单里不再单列。
    const list = (profiles?.profiles ?? []).filter((item) => item.id !== 'login')
    return list.map((item: TerminalProfile) => ({
      id: item.id,
      label: item.label,
      ...(item.reason ? { hint: item.reason } : {}),
      disabled: !item.available,
      onSelect: () => {
        void createTerminalTab(projectId!, { profileId: item.id })
      },
    }))
  }

  return (
    <section
      className={`terminal-dock${expanded ? ' is-open' : ''}${maximized ? ' is-maximized' : ''}`}
      aria-label="项目终端"
      style={
        expanded && !maximized
          ? ({ height: `${dockHeight}px` } as React.CSSProperties)
          : undefined
      }
    >
      {expanded && !maximized ? (
        <ResizeHandle
          edge="top"
          width={dockHeight}
          min={TERMINAL_MIN_HEIGHT}
          max={terminalManagerHeightMax(viewportHeight)}
          defaultWidth={TERMINAL_DEFAULT_HEIGHT}
          label="调整终端面板高度"
          clamp={clampHeight}
          onChange={(value) => setTerminalHeight(value)}
        />
      ) : null}

      {expanded ? (
        <>
          {activeMeta && (activeMeta.state === 'reserved' || activeMeta.state === 'starting') ? (
            <div className="terminal-starting" role="status">
              <span aria-hidden="true" />
              正在启动终端…
            </div>
          ) : null}
          <div className="terminal-dock-bar">
            <div className="terminal-dock-tabs" role="tablist" aria-label="终端标签">
              {tabs.map((tab) => {
                const selected = tab.id === activeId
                const badge = STATE_BADGE[tab.state]
                if (renamingId === tab.id) {
                  return (
                    <div key={tab.id} className="terminal-dock-tab is-editing">
                      <Input
                        value={renameDraft}
                        maxLength={TERMINAL_LIMITS.maxTitleLength}
                        aria-label="重命名终端标签"
                        autoFocus
                        onChange={(value) => setRenameDraft(value)}
                        onBlur={() => commitRename(tab.id)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            commitRename(tab.id)
                          } else if (event.key === 'Escape') {
                            event.preventDefault()
                            setRenamingId(null)
                          }
                        }}
                      />
                    </div>
                  )
                }
                return (
                  <div
                    key={tab.id}
                    className={`terminal-dock-tab${selected ? ' is-active' : ''}`}
                    role="presentation"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className="terminal-dock-tab-main"
                      title={`${tab.name}${badge ? `（${badge}）` : ''}${tab.detail ? ` · ${tab.detail}` : ''}`}
                      onClick={() => selectTerminalTab(projectId, tab.id)}
                      onDoubleClick={() => beginRename(tab)}
                    >
                      {tab.unread ? <span className="terminal-tab-dot" aria-label="有新的输出" /> : null}
                      <span className="terminal-dock-tab-name">{tab.name}</span>
                      {badge ? <span className="terminal-dock-tab-state">{badge}</span> : null}
                    </button>
                    <button
                      type="button"
                      className="terminal-dock-tab-close"
                      aria-label={`关闭 ${tab.name}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        void closeTerminalTab(tab.id)
                      }}
                    >
                      ×
                    </button>
                  </div>
                )
              })}
            </div>

            <Tooltip label="新建终端（默认 Shell）">
              <Button
                variant="ghost"
                className="terminal-dock-button"
                aria-label="新建终端"
                onClick={() => void createTerminalTab(projectId)}
              >
                ＋
              </Button>
            </Tooltip>
            <Menu
              label="选择 Shell 新建终端"
              align="start"
              triggerContent="▾"
              triggerTitle="选择 Shell"
              items={profileItems()}
            />

            <span className="terminal-dock-spacer" />

            <Tooltip label="搜索当前终端（⌘F / Ctrl+Shift+F）">
              <Button
                variant="ghost"
                className="terminal-dock-button"
                aria-label="搜索终端"
                aria-pressed={searchOpen}
                disabled={!activeId}
                onClick={() => {
                  if (searchOpen) closeSearch()
                  else setSearchOpen(true)
                }}
              >
                搜索
              </Button>
            </Tooltip>
            <Menu
              label="终端更多操作"
              items={[
                {
                  id: 'quote',
                  label: '引用选中文本到对话',
                  hint: '先在终端里拖选可见文本',
                  disabled: !activeId || terminalSelectionText(activeId).length === 0,
                  onSelect: () => void quoteSelection(),
                },
                {
                  id: 'rename',
                  label: '重命名标签',
                  hint: '也可以双击标签',
                  disabled: !activeMeta,
                  onSelect: () => {
                    if (activeMeta) beginRename(activeMeta)
                  },
                },
                {
                  id: 'clear',
                  label: '清除滚动历史',
                  hint: '不结束当前任务',
                  disabled: !activeId,
                  onSelect: () => {
                    if (activeId) clearTerminalScrollback(activeId)
                  },
                },
                {
                  id: 'close',
                  label: '关闭当前标签',
                  danger: true,
                  disabled: !activeMeta,
                  onSelect: () => {
                    if (activeMeta) void closeTerminalTab(activeMeta.id)
                  },
                },
              ]}
            />
            <Tooltip label={maximized ? '还原终端面板' : '最大化终端面板'}>
              <Button
                variant="ghost"
                className="terminal-dock-button"
                aria-label={maximized ? '还原终端面板' : '最大化终端面板'}
                onClick={() => setTerminalMaximized(!maximized)}
              >
                {maximized ? '还原' : '最大化'}
              </Button>
            </Tooltip>
            <Button
              variant="ghost"
              className="terminal-dock-button"
              aria-label="收起终端面板"
              onClick={() => setTerminalExpanded(projectId, false)}
            >
              收起
            </Button>
          </div>

          {searchOpen ? (
            <div className="terminal-dock-search">
              <Input
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                placeholder="在当前标签的滚动历史中搜索"
                aria-label="搜索终端输出"
                onChange={(value) => {
                  setSearchQuery(value)
                  if (!value) {
                    if (activeId) clearTerminalSearch(activeId)
                  } else if (activeId) {
                    searchNext(activeId, value)
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    if (activeId && searchQuery) {
                      if (event.shiftKey) searchPrevious(activeId, searchQuery)
                      else searchNext(activeId, searchQuery)
                    }
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    closeSearch()
                  }
                }}
              />
              <span className="terminal-dock-search-hint">Enter 下一个 · Shift+Enter 上一个 · Esc 关闭</span>
            </div>
          ) : null}

          <div className="terminal-dock-cwd" title={project ? project.root : undefined}>
            {project ? project.root : '项目'}
            {activeMeta?.cwdRel ? `/${activeMeta.cwdRel}` : ''}
            {activeMeta?.detail ? <span className="terminal-dock-detail"> · {activeMeta.detail}</span> : null}
          </div>

          {closingUnconfirmed && activeMeta ? (
            <div className="terminal-dock-retry" role="alert">
              <span>{activeMeta.detail}</span>
              <Button
                variant="ghost"
                className="terminal-dock-button"
                onClick={() => void retryCloseTerminal(activeMeta.id)}
              >
                重试
              </Button>
            </div>
          ) : null}

          <div
            className="terminal-dock-body"
            onContextMenu={(event) => {
              // 右键粘贴统一走纯文本、限额与预览确认。
              if (!activeId) return
              event.preventDefault()
              void pasteFromClipboard(activeId)
            }}
          >
            {activeId && !activeMeta?.orphan ? (
              <TerminalHost key={activeId} id={activeId} active={expanded} />
            ) : activeMeta?.orphan ? (
              <div className="terminal-dock-empty">
                <p>
                  这个终端没有可恢复的屏幕（页面已重载），只能结束它。
                  {activeMeta.detail ? ` · ${activeMeta.detail}` : ''}
                </p>
                <Button
                  variant="danger"
                  className="terminal-dock-button"
                  onClick={() => void retryCloseTerminal(activeMeta.id)}
                >
                  结束这个终端
                </Button>
              </div>
            ) : (
              <div className="terminal-dock-empty">
                <p>还没有终端。点击上方 ＋ 新建，或从 Shell 下拉选择。</p>
                {tabs.length === 0 ? (
                  <Button variant="primary" className="terminal-dock-button" onClick={() => void createTerminalTab(projectId)}>
                    新建终端
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        </>
      ) : null}
    </section>
  )
}
