import { useCallback, useEffect, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { TerminalEvent, TerminalInfo } from '@nioma/protocol'
import { modeAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { confirm } from '../ui'

/**
 * 项目内置终端的最小原型面板（M0）。
 *
 * 只覆盖贯通必需的部分：最小多标签（新建/切换/关闭）、xterm + fit、
 * 首次打开确认、事件订阅与 ACK、背压透传。重命名、拖动/最大化、搜索、
 * 主题变量、选区引用与跨会话保留由 M3/M4 接管。
 */

type Phase = 'idle' | 'starting' | 'running' | 'exited' | 'failed'

const PHASE_LABEL: Record<Phase, string> = {
  idle: '',
  starting: '启动中',
  running: '运行中',
  exited: '已退出',
  failed: '不可用',
}

/** 本次应用运行期间已经确认过“终端以系统账户运行”的项目（文档 3.2）。 */
const warnedProjects = new Set<string>()

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface Tab {
  info: TerminalInfo
  phase: Phase
  detail: string | null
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

    // 先订阅事件再启动：首个提示符可能早于 start 的响应，快速退出也一样。
    const unsubscribe = window.nioma.terminal.onEvent((event: TerminalEvent) => {
      if (event.id !== id) return
      switch (event.kind) {
        case 'started':
          onPhase('running')
          break
        case 'data':
          // 解析完成后确认最高连续序号；ACK 依赖解析回调而不是 rAF。
          term.write(event.data, () => {
            window.nioma.terminal.ack({ id, seq: event.seq })
          })
          break
        case 'exit':
          term.options.disableStdin = true
          onPhase('exited')
          onDetail(`退出码 ${event.code === null ? '未知' : event.code}`)
          break
        case 'error':
          term.options.disableStdin = true
          onPhase('failed')
          onDetail(event.code)
          break
      }
    })

    const dataDisposable = term.onData((data) => {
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
        onPhase('failed')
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

export function TerminalDock(): React.JSX.Element | null {
  const mode = useAtomValue(modeAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const projects = useAtomValue(projectsAtom)
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [visible, setVisible] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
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

  if (mode !== 'agent' || !projectId) return null

  async function openTerminal(): Promise<void> {
    if (!projectId || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setMessage(null)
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

      const profiles = await window.nioma.terminal.profiles()
      const profileId = profiles.defaultProfileId
      if (!profileId) {
        setMessage('当前没有可用的 Shell')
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
      setMessage(errorText(error))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  async function closeActive(): Promise<void> {
    if (!active) return
    if (active.phase === 'starting' || active.phase === 'running') {
      const confirmed = await confirm({
        title: '关闭终端？',
        content: '将结束这个终端及其中的程序。',
        tone: 'danger',
        okText: '结束终端',
      })
      if (!confirmed) return
    }
    const id = active.info.id
    const remaining = tabs.filter((tab) => tab.info.id !== id)
    setTabs(remaining)
    setActiveId(remaining.at(-1)?.info.id ?? null)
    if (remaining.length === 0) setVisible(false)
    await window.nioma.terminal.close(id).catch(() => undefined)
  }

  return (
    <section className={`terminal-dock${visible ? ' is-open' : ''}`} aria-label="项目终端">
      <div className="terminal-dock-bar">
        <button
          type="button"
          className="terminal-dock-toggle"
          disabled={busy}
          onClick={() => {
            if (visible) setVisible(false)
            else if (tabs.length === 0) void openTerminal()
            else setVisible(true)
          }}
        >
          {visible ? '收起终端' : tabs.length > 0 ? '展开终端' : '终端'}
        </button>
        {tabs.map((tab, index) => (
          <button
            key={tab.info.id}
            type="button"
            className={`terminal-dock-tab${tab.info.id === activeId ? ' is-active' : ''}`}
            aria-pressed={tab.info.id === activeId}
            onClick={() => setActiveId(tab.info.id)}
          >
            终端 {index + 1}
            {tab.phase === 'exited'
              ? '（已退出）'
              : tab.phase === 'failed'
                ? '（不可用）'
                : tab.phase === 'starting'
                  ? '（启动中）'
                  : ''}
          </button>
        ))}
        {tabs.length > 0 ? (
          <button
            type="button"
            className="terminal-dock-new"
            aria-label="新建终端"
            disabled={busy}
            onClick={() => void openTerminal()}
          >
            ＋
          </button>
        ) : null}
        {message ? (
          <span className="terminal-dock-error" role="status">
            {message}
          </span>
        ) : null}
        <span className="terminal-dock-spacer" />
        {active ? (
          <span className="terminal-dock-meta">
            {project?.name ?? '项目'}
            {active.info.cwdRel ? ` / ${active.info.cwdRel}` : ''}
            {active.phase ? ` · ${PHASE_LABEL[active.phase]}` : ''}
            {active.detail ? `（${active.detail}）` : ''}
          </span>
        ) : null}
        {active ? (
          <button type="button" className="terminal-dock-close" onClick={() => void closeActive()}>
            关闭终端
          </button>
        ) : null}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.info.id}
          className="terminal-dock-body"
          hidden={!visible || tab.info.id !== activeId}
        >
          <TerminalPane
            id={tab.info.id}
            onPhase={(phase) => updateTab(tab.info.id, { phase })}
            onDetail={(detail) => updateTab(tab.info.id, { detail })}
          />
        </div>
      ))}
    </section>
  )
}
