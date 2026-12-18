import { useCallback, useEffect, useRef, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { ListeningService, ServicesSnapshot } from '@nioma/protocol'
import { activeSessionIdAtom, sessionsAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { selectTerminalTab } from '../lib/terminal-manager'
import { Menu, type MenuItem } from '../ui'

/** 轮询间隔：5 秒足够，一次扫描只跑一个带 2 秒超时的 lsof。 */
const POLL_MS = 5_000

/** 一条服务的展示摘要：端口 · 进程 · 来源。 */
export function serviceSummary(service: ListeningService): string {
  const ports = service.ports.join(' · ')
  const owner =
    service.owner.kind === 'session'
      ? `会话「${service.owner.title}」`
      : service.owner.kind === 'terminal'
        ? `终端 · ${service.owner.projectName}`
        : service.owner.label
  const process = service.command ? ` · ${service.command}` : ''
  return `端口 ${ports}${process} · ${owner}`
}

/** 扫描时间：hh:mm，供菜单底部说明用。 */
function scanClock(scannedAt: number): string {
  const date = new Date(scannedAt)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function ServiceMenu(): React.JSX.Element | null {
  const [snapshot, setSnapshot] = useState<ServicesSnapshot | null>(null)
  const activeSession = useAtomValue(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const setActiveSession = useSetAtom(activeSessionIdAtom)
  const setActiveProject = useSetAtom(activeProjectIdAtom)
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
  if (services.length === 0) return null

  function openService(service: ListeningService): void {
    const owner = service.owner
    if (owner.kind === 'session') {
      if (owner.sessionId !== activeSession) setActiveSession(owner.sessionId)
      return
    }
    if (owner.kind !== 'terminal') return
    const targetProject = owner.projectId
    if (projectId !== targetProject) {
      // 终端归项目所有：先切到那个项目（必要时通过它的会话），再展开并选中标签。
      const session = sessions.find((item) => item.projectId === targetProject)
      setActiveProject(targetProject)
      if (session) setActiveSession(session.id)
    }
    selectTerminalTab(targetProject, owner.terminalId)
  }

  const items: MenuItem[] = services.map((service) => ({
    id: service.id,
    label: serviceSummary(service),
    ...(service.owner.kind === 'session' ? { hint: service.owner.label } : {}),
    onSelect: () => openService(service),
  }))

  const footer = snapshot?.partial
    ? '系统端口扫描不可用，列表可能不完整'
    : `扫描于 ${scanClock(snapshot?.scannedAt ?? Date.now())}`
  items.push({ id: '__footer__', label: footer, disabled: true, onSelect: () => {} })

  return (
    <Menu
      label={`正在运行的服务 · ${services.length} 个`}
      align="start"
      triggerClassName="service-menu-trigger"
      triggerTitle={services.map((service) => serviceSummary(service)).join('\n')}
      triggerContent={
        <>
          <span className="service-dot" aria-hidden="true" />
          <span>服务 {services.length}</span>
        </>
      }
      items={items}
      onOpen={load}
    />
  )
}
