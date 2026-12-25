import { useCallback, useEffect, useRef, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { ListeningService, ServicesSnapshot } from '@nioma/protocol'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { selectTerminalTab } from '../lib/terminal-manager'
import { tabOfSession } from '../lib/session-tab'
import { formatIpcError } from '../lib/ipc-error'
import { addSessionQuoteDraftAtom } from '../atoms/quote-drafts'
import { useLinkOpener } from '../lib/link-open'
import { CopyIcon } from './ChatChrome'
import { Button, Popover, Tooltip, confirm, notify } from '../ui'

/** 轮询间隔：5 秒足够，一次扫描只跑带 2 秒超时的系统命令。 */
const POLL_MS = 5_000

/** 一条服务的来源：谁启动的（Agent 会话 / 内置终端 / 外部程序）。 */
export function serviceOrigin(service: ListeningService): string {
  const owner = service.owner
  if (owner.kind === 'session') return `Agent · 会话「${owner.title}」`
  if (owner.kind === 'terminal') return `终端 · ${owner.projectName}`
  return owner.app ? `外部 · ${owner.app}` : '外部程序'
}

const nonWeb = new Set(['Kotlin Daemon', 'Gradle Daemon', 'Redis', 'PostgreSQL', 'MongoDB', 'MySQL'])

function purpose(kind: string): string {
  if (kind === 'Kotlin Daemon') return 'Kotlin 后台编译 · 内部通信端口'
  if (kind === 'Gradle Daemon') return 'Gradle 后台构建 · 内部通信端口'
  if (nonWeb.has(kind)) return '数据库连接 · 非网页端口'
  if (['Vite', 'Angular', 'Vue', 'React', 'Webpack', 'Storybook'].includes(kind)) return '前端开发与预览'
  if (['Next.js', 'Nuxt', 'Astro', 'SvelteKit', 'Remix', 'Spring Boot', 'Flask', 'Django', 'FastAPI', 'Uvicorn', 'Gunicorn'].includes(kind)) return 'Web 应用或接口服务'
  if (kind === 'Docker') return '容器端口转发 · 协议未知'
  return '用途未识别 · 未确认是否支持 HTTP'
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
      : owner.kind === 'terminal'
        ? `内置终端 · ${owner.projectName}`
        : '外部程序启动（Nioma 不能停止）'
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

/** 面板内的两个 tab：Nioma 内部（Agent 会话/内置终端）与外部程序。 */
type ServiceTab = 'internal' | 'external'

function ServiceMark({ kind }: { kind: string }): React.JSX.Element {
  return (
    <svg className="service-mark" data-kind={kind} width="15" height="15" viewBox="0 0 16 16"
      fill="currentColor" aria-hidden="true">
      {kind === 'Vue' ? <path d="M0 2h3.5L8 10l4.5-8H16L8 16ZM4 2h2.5L8 4.5 9.5 2H12L8 9Z" />
        : kind === 'Vite' ? <path d="M9 0 2 9h5l-1 7 8-10H9Z" />
        : kind === 'Node' ? <path fillRule="evenodd" d="M8 0 15 4v8l-7 4-7-4V4ZM8 2 3 5v6l5 3 5-3V5Z" />
        : <circle cx="8" cy="8" r="4" />}
    </svg>
  )
}

async function copyAddress(url: string): Promise<void> {
  try {
    await window.nioma.clipboard.write(url)
    notify.success({ title: '服务地址已复制' })
  } catch (error) {
    notify.error({ title: '复制失败', description: formatIpcError(error) })
  }
}

export function ServiceMenu(): React.JSX.Element | null {
  const links = useLinkOpener()
  const addQuote = useSetAtom(addSessionQuoteDraftAtom)
  function quote(service: ListeningService): void {
    const text = [
      [service.kind, service.entry, purpose(service.kind)].filter(Boolean).join(' · '),
      `监听 ${service.address} · 端口 ${service.ports.join('、')} · PID ${service.pid}`,
      serviceOrigin(service),
      service.parent && `父进程 ${service.parent}`,
    ].filter(Boolean).join('\n')
    const result = addQuote({ source: 'service', text })
    if (result === 'added') setOpen(false)
    else notify.warn({ title: result === 'duplicate' ? '已引用该服务' : '无法添加引用，请检查会话和引用数量' })
  }

  const [snapshot, setSnapshot] = useState<ServicesSnapshot | null>(null)
  const [open, setOpen] = useState(false)
  const [busyPid, setBusyPid] = useState<number | null>(null)
  const [tab, setTab] = useState<ServiceTab>('internal')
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
  const internalServices = services.filter((service) => service.owner.kind !== 'external')
  const externalServices = services.filter((service) => service.owner.kind === 'external')
  const tabServices = tab === 'internal' ? internalServices : externalServices
  const tabs: Array<{ key: ServiceTab; label: string; count: number }> = [
    { key: 'internal', label: '内部', count: internalServices.length },
    { key: 'external', label: '外部', count: externalServices.length },
  ]
  useEffect(() => {
    // 当前 tab 空了就切到有内容的那个：停止最后一个服务后不至于停在空列表。
    if (tab === 'internal' && internalServices.length === 0 && externalServices.length > 0) {
      setTab('external')
    } else if (tab === 'external' && externalServices.length === 0 && internalServices.length > 0) {
      setTab('internal')
    }
  }, [tab, internalServices.length, externalServices.length])
  useEffect(() => {
    if (services.length === 0) setOpen(false)
  }, [services.length])

  if (services.length === 0) return null

  function openOrigin(service: ListeningService): void {
    setOpen(false)
    const owner = service.owner
    if (owner.kind === 'external') return
    if (owner.kind === 'session') {
      // 同步切模式、项目与会话：只改 activeId 会被 SessionList 的作用域兜底
      // 拉回当前项目/模式，界面会先闪一下再跳走。
      const target = sessions.find((item) => item.id === owner.sessionId)
      if (target) {
        // 同步切标签、项目与会话：general 会话在 Chat 标签下，项目会话在 Agent 标签下。
        setMode(tabOfSession(target))
        if (tabOfSession(target) === 'agent' && target.projectId) setActiveProject(target.projectId)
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
    : `上次扫描 ${scanClock(snapshot?.scannedAt ?? Date.now())}`
  return (
    <Popover
      label="正在运行的服务"
      placement="top"
      maxWidth={470}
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
          <strong>运行中的服务</strong>
          <span className="service-panel-count">{services.length} 个</span>
          <Button variant="ghost" className="service-icon" aria-label="重新扫描服务" title="重新扫描服务" onClick={load}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M14 2v5H9M14 7a6 6 0 1 0-.6 4" />
            </svg>
          </Button>
        </div>
        <div className="service-tabs" role="tablist" aria-label="服务来源">
          {tabs.map((item) => (
            <Button
              key={item.key}
              variant="ghost"
              role="tab"
              disabled={!item.count}
              aria-selected={tab === item.key}
              className={`service-tab${tab === item.key ? ' service-tab-active' : ''}`}
              onClick={() => setTab(item.key)}
            >
              {item.label}
              <span className="service-tab-count">{item.count}</span>
            </Button>
          ))}
        </div>
        <ul className="service-list">
          {tabServices.map((service) => (
            <li key={service.id} className="service-row">
              <ServiceMark kind={service.kind} />
              <div className="service-info">
                <div className="service-endpoint">
                  <strong>{service.kind} {service.entry}</strong>
                  <span className="service-pid">PID {service.pid}</span>
                  <Button variant="ghost" className="service-origin" disabled={!activeSession}
                    title={activeSession ? '引用到对话' : '请先进入会话'} onClick={() => quote(service)}>引用到对话</Button>
                </div>
                <div>{purpose(service.kind)}</div>
                {service.ports.map((port) => {
                  const address = `localhost:${port}`
                  const url = `http://${address}`
                  const openAddress = () => {
                    if (links.plan(url).defaultMethod === 'in-app') setOpen(false)
                    links.open(url)
                  }
                  const canBrowse = !nonWeb.has(service.kind)
                  return (
                    <div key={port} className="service-endpoint">
                      {canBrowse ? (
                        <Button variant="ghost" className="service-address" onClick={openAddress}>
                          {address}
                        </Button>
                      ) : <code>{address}</code>}
                      <div className="service-actions">
                        {canBrowse && activeSession && (
                          <Button variant="ghost" aria-label={`在内置浏览器中打开 ${address}`}
                            onClick={() => { setOpen(false); links.open(url, 'in-app') }}>内置浏览器</Button>
                        )}
                        {canBrowse && (
                          <Tooltip label="在系统浏览器中打开">
                            <Button variant="ghost" className="service-icon"
                              aria-label={`在系统浏览器中打开 ${address}`} onClick={() => links.open(url, 'system')}>
                              <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
                                stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                                <circle cx="12" cy="12" r="10" />
                                <ellipse cx="12" cy="12" rx="4.5" ry="10" />
                                <path d="M2 12h20" />
                              </svg>
                            </Button>
                          </Tooltip>
                        )}
                        <Tooltip label="复制地址">
                          <Button variant="ghost" className="service-icon"
                            aria-label={`复制 ${address}`} onClick={() => void copyAddress(canBrowse ? url : address)}>
                            <CopyIcon />
                          </Button>
                        </Tooltip>
                      </div>
                    </div>
                  )
                })}
                <div className="service-row-meta" title={serviceDetail(service)}>
                  {service.owner.kind === 'external' ? (
                    <span>{service.owner.app && service.owner.app !== service.command ? service.owner.app : service.parent ? '外部程序' : '未知来源'}</span>
                  ) : (
                    <Button variant="ghost" className="service-origin"
                      aria-label={`打开 ${serviceSummary(service)}`} onClick={() => openOrigin(service)}>
                      {serviceOrigin(service)}
                    </Button>
                  )}
                  <span> · {service.command}</span>
                  {service.parent && <span> · 父进程 {service.parent}</span>}
                </div>
              </div>
              {service.owner.kind !== 'external' && (
                <Button
                  variant="ghost"
                  className="service-stop"
                  aria-label={`停止端口 ${service.ports.join('、')} 的服务`}
                  disabled={busyPid === service.pid}
                  onClick={() => void stopService(service)}
                >
                  {busyPid === service.pid ? '停止中…' : '停止'}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {tabServices.length === 0 ? (
          <p className="service-empty">
            {tab === 'external'
              ? '没有外部程序启动的服务。在 Ghostty / WebStorm 等手动启动的 dev server 会出现在这里。'
              : '没有 Agent 会话或内置终端启动的服务。'}
          </p>
        ) : null}
        <div className="service-panel-foot">{footer}</div>
      </div>
    </Popover>
  )
}
