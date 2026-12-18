import { useCallback, useEffect, useRef, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { ListeningService, ServicesSnapshot } from '@nioma/protocol'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { selectTerminalTab } from '../lib/terminal-manager'
import { formatIpcError } from '../lib/ipc-error'
import { Button, Popover, confirm, notify } from '../ui'

/** 轮询间隔：5 秒足够，一次扫描只跑带 2 秒超时的系统命令。 */
const POLL_MS = 5_000

/** 一条服务的来源：谁启动的（Agent 会话 / 内置终端）。 */
export function serviceOrigin(service: ListeningService): string {
  const owner = service.owner
  if (owner.kind === 'session') return `Agent · 会话「${owner.title}」`
  return `终端 · ${owner.projectName}`
}

/** 一条服务的展示摘要：端口 · 类型 · 来源。 */
export function serviceSummary(service: ListeningService): string {
  const ports = service.ports.join(' · ')
  const kind = service.kind ? ` · ${service.kind}` : ''
  return `端口 ${ports}${kind} · ${serviceOrigin(service)}`
}

/** 完整说明（悬停提示用）：类型、端口、进程、来源与命令行。 */
function serviceDetail(service: ListeningService): string {
  const owner = service.owner
  const origin =
    owner.kind === 'session'
      ? `Agent 会话「${owner.title}」· ${owner.label}`
      : `内置终端 · ${owner.projectName}`
  const parts = [
    `${service.kind} · 端口 ${service.ports.join('、')}`,
    `PID ${service.pid} · ${service.command}`,
    origin,
    service.commandLine,
  ]
  return parts.filter(Boolean).join('\n')
}

/** 扫描时间：hh:mm，供面板底部说明用。 */
function scanClock(scannedAt: number): string {
  const date = new Date(scannedAt)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function ServiceMenu(): React.JSX.Element | null {
  const [snapshot, setSnapshot] = useState<ServicesSnapshot | null>(null)
  const [open, setOpen] = useState(false)
  const [busyPid, setBusyPid] = useState<number | null>(null)
  const activeSession = useAtomValue(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const setActiveSession = useSetAtom(activeSessionIdAtom)
  const setActiveProject = useSetAtom(activeProjectIdAtom)
  const setMode = useSetAtom(modeAtom)
  const timerRef = useRef<number | undefined>(undefined)

  const load = useCallback(() => {
    void window.nioma?.services
      ?.list()
      .then((next) => setSnapshot(next))
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    let disposed = false
    const tick = (): void => {
      if (disposed) return
      load()
      timerRef.current = window.setTimeout(tick, POLL_MS)
    }
    tick()
    // 切回窗口时立即重扫一次，不必等下一个轮询周期。
    const onFocus = (): void => load()
    window.addEventListener('focus', onFocus)
    return () => {
      disposed = true
      window.clearTimeout(timerRef.current)
      window.removeEventListener('focus', onFocus)
    }
  }, [load])

  const services = snapshot?.services ?? []
  useEffect(() => {
    if (services.length === 0) setOpen(false)
  }, [services.length])

  if (services.length === 0) return null

  function openService(service: ListeningService): void {
    setOpen(false)
    const owner = service.owner
    if (owner.kind === 'session') {
      // 同步切模式、项目与会话：只改 activeId 会被 SessionList 的作用域兜底
      // 拉回当前项目/模式，界面会先闪一下再跳走。
      const target = sessions.find((item) => item.id === owner.sessionId)
      if (target) {
        setMode(target.mode)
        setActiveProject(target.mode === 'agent' && target.projectId ? target.projectId : null)
        setActiveSession(target.id)
      } else if (owner.sessionId !== activeSession) {
        setActiveSession(owner.sessionId)
      }
      return
    }
    const targetProject = owner.projectId
    setMode('agent')
    if (projectId !== targetProject) {
      // 终端归项目所有：先切到那个项目（必要时通过它的会话），再展开并选中标签。
      const session = sessions.find(
        (item) => item.mode === 'agent' && item.projectId === targetProject,
      )
      setActiveProject(targetProject)
      if (session) setActiveSession(session.id)
    }
    selectTerminalTab(targetProject, owner.terminalId)
  }

  async function stopService(service: ListeningService): Promise<void> {
    const ok = await confirm({
      title: '停止服务',
      content: `将结束端口 ${service.ports.join('、')} 的 ${service.kind} 进程（PID ${service.pid}，${serviceOrigin(service)}）。`,
      okText: '停止',
      tone: 'danger',
    })
    if (!ok) return
    setBusyPid(service.pid)
    try {
      const result = await window.nioma.services.stop({ pid: service.pid })
      if (result.stopped) {
        notify.success({ title: '服务已停止', description: serviceSummary(service) })
      } else {
        notify.warn({ title: '已发送停止信号，但进程尚未退出', description: serviceSummary(service) })
      }
    } catch (error) {
      notify.error({ title: '停止服务失败', description: formatIpcError(error) })
    } finally {
      setBusyPid(null)
      load()
    }
  }

  const triggerLabel = `正在运行的服务 · ${services.length} 个`
  const triggerTitle = services.map((service) => serviceSummary(service)).join('\n')
  const footer = snapshot?.partial
    ? '系统端口扫描不可用，列表可能不完整'
    : `扫描于 ${scanClock(snapshot?.scannedAt ?? Date.now())}`

  return (
    <Popover
      label="正在运行的服务"
      placement="top"
      maxWidth={380}
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button
          variant="ghost"
          className="service-menu-trigger"
          aria-label={triggerLabel}
          title={triggerTitle}
        >
          <span className="service-dot" aria-hidden="true" />
          <span>服务 {services.length}</span>
        </Button>
      }
    >
      <div className="service-panel">
        <div className="service-panel-head">
          <span>正在运行的服务</span>
          <span className="service-panel-count">共 {services.length} 个</span>
        </div>
        <ul className="service-list">
          {services.map((service) => (
            <li key={service.id} className="service-row">
              <Button
                variant="ghost"
                className="service-row-main"
                aria-label={`打开 ${serviceSummary(service)}`}
                title={serviceDetail(service)}
                onClick={() => openService(service)}
              >
                <span className="service-row-head">
                  <span className="service-kind">{service.kind}</span>
                  <span className="service-ports">端口 {service.ports.join(' · ')}</span>
                </span>
                <span className="service-row-meta">
                  <span className={`service-origin service-origin-${service.owner.kind}`}>
                    {serviceOrigin(service)}
                  </span>
                  <span className="service-command">{service.command}</span>
                </span>
              </Button>
              <Button
                variant="ghost"
                className="service-stop"
                aria-label={`停止端口 ${service.ports.join('、')} 的服务`}
                disabled={busyPid === service.pid}
                onClick={() => void stopService(service)}
              >
                {busyPid === service.pid ? '停止中…' : '停止'}
              </Button>
            </li>
          ))}
        </ul>
        <div className="service-panel-foot">{footer}</div>
      </div>
    </Popover>
  )
}
