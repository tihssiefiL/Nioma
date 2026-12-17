import { useCallback, useEffect, useRef, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { TerminalEvent, TerminalInfo } from '@nioma/protocol'
import { appViewAtom, settingsSectionAtom } from '../atoms/app-view-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { modeAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { Button, confirm, notify, Tooltip } from '../ui'
import { CloseIcon } from '../ui/icons'

/**
 * 项目内置终端的最小原型面板（M0）。
 *
 * 只覆盖贯通必需的部分：最小多标签（新建/切换/关闭）、xterm + fit、
 * 首次打开确认、事件订阅与 ACK、背压透传。重命名、拖动/最大化、搜索、
 * 主题变量、选区引用与跨会话保留由 M3/M4 接管。
 */

type Phase = 'starting' | 'running' | 'exited' | 'failed'

const PHASE_LABEL: Record<Phase, string> = {
  starting: '启动中',
  running: '运行中',
  exited: '已退出',
  failed: '不可用',
}

/** 本次应用运行期间已经确认过“终端以系统账户运行”的项目（文档 3.2）。 */
const warnedProjects = new Set<string>()

function errorText(error: unknown): string {
  return formatIpcError(error).replace(/^TerminalServiceError:\s*/, '').replace(/^TERMINAL_[A-Z_]+:\s*/, '')
}

interface Tab {
  info: TerminalInfo
  phase: Phase
  detail: string | null
}

function TerminalIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 5 7 7-7 7m9-1h7" />
    </svg>
  )
}

function TerminalPane({
  id,
  onPhase,
  onDetail,
}: {
  id: string
  onPhase: (phase: Phase) => void
  onDetail: (detail: string | null) => void
}): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const light = document.documentElement.dataset.theme === 'light'
    const term = new Terminal({
      cols: 80,
      rows: 24,
      fontSize: 13,
      fontFamily:
        '"SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, "PingFang SC", "Microsoft YaHei Mono", monospace',
      cursorBlink: true,
      scrollback: 10_000,
      theme: light
        ? { background: '#ffffff', foreground: '#1f2328', cursor: '#1f2328' }
        : { background: '#0f1115', foreground: '#e6e8eb', cursor: '#e6e8eb' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)

    let disposed = false
    let started = false
    let waitingForOutput = true
    let fallback: number | undefined
    function reveal() {
      if (disposed || !waitingForOutput) return
      waitingForOutput = false
      window.clearTimeout(fallback)
      onPhase('running')
    }

    function finish(phase: 'exited' | 'failed') {
      waitingForOutput = false
      window.clearTimeout(fallback)
      term.options.disableStdin = true
      onPhase(phase)
    }

    // 先订阅事件再启动：首个提示符可能早于 start 的响应，快速退出也一样。
    const unsubscribe = window.nioma.terminal.onEvent((event: TerminalEvent) => {
      if (event.id !== id) return
      switch (event.kind) {
        case 'started':
          // 首批输出解析完就显示，静默启动的 Shell 也能进入交互。
          if (waitingForOutput) fallback = window.setTimeout(reveal, 1200)
          break
        case 'data':
          // 解析完成后确认最高连续序号；ACK 依赖解析回调而不是 rAF。
          term.write(event.data, () => {
            window.nioma.terminal.ack({ id, seq: event.seq })
            reveal()
          })
          break
        case 'exit':
          finish('exited')
          onDetail(`退出码 ${event.code === null ? '未知' : event.code}`)
          break
        case 'error':
          finish('failed')
          onDetail(event.code)
          break
      }
    })

    const dataDisposable = term.onData((data) => {
      reveal()
      void window.nioma.terminal.write(id, data).catch(() => undefined)
    })
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      window.nioma.terminal.resize({ id, cols, rows })
    })

    const startOnce = (): void => {
      if (disposed || started) return
      const rect = host.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return
      try {
        fit.fit()
      } catch {
        return
      }
      started = true
      void window.nioma.terminal.start({ id, cols: term.cols, rows: term.rows }).catch((error: unknown) => {
        if (disposed) return
        finish('failed')
        onDetail(errorText(error))
      })
    }

    // 容器可见或尺寸变化时合并 fit；首次拿到真实尺寸后才发送 start。
    const observer = new ResizeObserver(() => {
      if (disposed) return
      const rect = host.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return
      try {
        fit.fit()
      } catch {
        // 忽略瞬时布局错误，下一次变化再试
      }
      startOnce()
    })
    observer.observe(host)
    startOnce()

    return () => {
      disposed = true
      window.clearTimeout(fallback)
      observer.disconnect()
      unsubscribe()
      dataDisposable.dispose()
      resizeDisposable.dispose()
      term.dispose()
    }
    // onPhase/onDetail 由稳定的 setState 包装，仅按 id 重建实例。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  return <div className="terminal-host" ref={hostRef} />
}

export interface TerminalToggle {
  visible: boolean
  busy: boolean
  count: number
  toggle: () => void
}

export function TerminalDock({ children }: {
  children: (terminal: TerminalToggle | undefined) => React.ReactNode
}): React.JSX.Element {
  const mode = useAtomValue(modeAtom)
  const setView = useSetAtom(appViewAtom)
  const setSection = useSetAtom(settingsSectionAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const projects = useAtomValue(projectsAtom)
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [visible, setVisible] = useState(false)
  const [preparingProject, setPreparingProject] = useState<string | null>(null)
  const preparing = !!projectId && preparingProject === projectId
  const expanded = visible || preparing
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  const project = projects.find((item) => item.id === projectId) ?? null
  const active = tabs.find((tab) => tab.info.id === activeId) ?? null

  const updateTab = useCallback(
    (id: string, patch: Partial<Pick<Tab, 'phase' | 'detail'>>): void => {
      setTabs((previous) => previous.map((tab) => (tab.info.id === id ? { ...tab, ...patch } : tab)))
    },
    [],
  )

  const stripRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (visible) stripRef.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, visible])

  // 原型简化：切到别的项目时结束已有终端并收起，避免留下没有界面的进程。
  useEffect(() => {
    if (tabs.length === 0) return
    if (tabs.every((tab) => tab.info.projectId === projectId)) return
    const stale = tabs.filter((tab) => tab.info.projectId !== projectId).map((tab) => tab.info.id)
    setTabs((previous) => previous.filter((tab) => tab.info.projectId === projectId))
    setActiveId(null)
    setVisible(false)
    for (const id of stale) void window.nioma.terminal.close(id).catch(() => undefined)
  }, [projectId, tabs])

  const enabled = mode === 'agent' && !!projectId

  async function openTerminal(): Promise<void> {
    if (!projectId || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      if (!warnedProjects.has(projectId)) {
        const confirmed = await confirm({
          title: '在项目中打开终端',
          content: (
            <p>
              终端以你的系统账户运行，命令可以访问项目之外的文件和配置。初始目录：
              {project ? `${project.name}（${project.root}）` : '项目根目录'}
            </p>
          ),
          okText: '打开终端',
        })
        if (!confirmed) return
        warnedProjects.add(projectId)
      }

      if (!tabs.length) setPreparingProject(projectId)
      const profiles = await window.nioma.terminal.profiles()
      const profileId = profiles.defaultProfileId
      if (!profileId) {
        notify.error({ title: '当前没有可用的 Shell' })
        return
      }
      const info = await window.nioma.terminal.create({
        requestId: crypto.randomUUID(),
        projectId,
        profileId,
      })
      setTabs((previous) => [...previous, { info, phase: 'starting', detail: null }])
      setActiveId(info.id)
      setVisible(true)
    } catch (error) {
      if (formatIpcError(error).includes('TERMINAL_LIMIT_REACHED:')) {
        notify.error({
          title: '已达到终端标签上限',
          description: errorText(error).replace(/^已达到终端标签上限（(.*)）$/, '$1') + '。请关闭不再使用的标签，或调整上限。',
          action: {
            label: '调整终端上限',
            onClick: () => { setSection('terminal'); setView('settings') },
          },
        })
      } else {
        notify.error({ title: '无法打开终端', description: errorText(error) })
      }
    } finally {
      setPreparingProject(null)
      busyRef.current = false
      setBusy(false)
    }
  }

  async function closeTab(tab: Tab, index: number): Promise<void> {
    if (tab.phase === 'starting' || tab.phase === 'running') {
      const confirmed = await confirm({
        title: `关闭终端 ${index + 1}？`,
        content: '将结束这个终端及其中的程序。',
        tone: 'danger',
        okText: '结束终端',
      })
      if (!confirmed) return
    }
    const id = tab.info.id
    setTabs((previous) => previous.filter((item) => item.info.id !== id))
    // 关闭后台标签不改变选择，关闭当前标签优先选右侧邻居。
    const neighbor = tabs[index + 1] ?? tabs[index - 1]
    setActiveId((current) => current === id ? neighbor?.info.id ?? null : current)
    if (!neighbor) setVisible(false)
    await window.nioma.terminal.close(id).catch(() => undefined)
  }

  function toggle() {
    if (tabs.length === 0) void openTerminal()
    else setVisible((open) => !open)
  }

  // 收起只隐藏面板，保留 xterm 实例、滚动记录和正在运行的进程。
  return (
    <>
      {enabled && (preparing || tabs.length > 0) && (
        <section className="terminal-dock" aria-label="项目终端" inert={!expanded}>
          <div className="terminal-dock-bar">
            <div className="terminal-dock-tabs" ref={stripRef}>
              {preparing && <div className="terminal-dock-tab is-active">
                <span className="terminal-dock-label"><TerminalIcon />终端 1</span>
              </div>}
              {tabs.map((tab, index) => (
                <div key={tab.info.id} className={`terminal-dock-tab${tab.info.id === activeId ? ' is-active' : ''}`}>
                  <Button variant="ghost" className="terminal-dock-label"
                    aria-pressed={tab.info.id === activeId} onClick={() => setActiveId(tab.info.id)}>
                    <TerminalIcon />
                    终端 {index + 1}
                    {(tab.phase === 'exited' || tab.phase === 'failed') && `（${PHASE_LABEL[tab.phase]}）`}
                  </Button>
                  <Tooltip label={`关闭终端 ${index + 1}`}>
                    <Button variant="ghost" className="terminal-dock-close" disabled={busy}
                      aria-label={`关闭终端 ${index + 1}`} onClick={() => void closeTab(tab, index)}>
                      <CloseIcon />
                    </Button>
                  </Tooltip>
                </div>
              ))}
            </div>
            <Tooltip label="新建终端">
              <Button variant="ghost" className="terminal-dock-new" aria-label="新建终端"
                disabled={busy} onClick={() => void openTerminal()}>
                <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path d="M3.5 10h13M10 3.5v13" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                </svg>
              </Button>
            </Tooltip>
            <span className="terminal-dock-spacer" />
            {active && active.phase !== 'starting' ? (
              <span className="terminal-dock-meta">
                {project?.name ?? '项目'}
                {active.info.cwdRel ? ` / ${active.info.cwdRel}` : ''}
                {active.phase ? ` · ${PHASE_LABEL[active.phase]}` : ''}
                {active.detail ? `（${active.detail}）` : ''}
              </span>
            ) : null}
          </div>
          {preparing && <div className="terminal-dock-body" />}
          {tabs.map((tab) => (
            <div
              key={tab.info.id}
              className="terminal-dock-body"
              aria-busy={tab.phase === 'starting'}
              hidden={tab.info.id !== activeId}
            >
              <TerminalPane
                id={tab.info.id}
                onPhase={(phase) => updateTab(tab.info.id, { phase })}
                onDetail={(detail) => updateTab(tab.info.id, { detail })}
              />
            </div>
          ))}
          {(preparing || active?.phase === 'starting') && (
            <div className="terminal-starting" role="status">
              <TerminalIcon /> 正在启动终端<span aria-hidden="true" />
            </div>
          )}
        </section>
      )}
      {children(enabled ? { visible: expanded, busy, count: tabs.length, toggle } : undefined)}
    </>
  )
}
