import { useEffect, useState } from 'react'
import { useSetAtom } from 'jotai'
import type { ChannelPublic, ShortcutState } from '@nioma/protocol'
import { activeSessionIdAtom, sessionsAtom } from './atoms/session-atoms'
import { ChatView } from './components/ChatView'
import { FilePanel } from './components/FilePanel'
import { OnboardingView } from './components/OnboardingView'
import { ProjectList } from './components/ProjectList'
import { SessionList } from './components/SessionList'
import { SettingsView } from './components/SettingsView'

type View = 'chat' | 'settings'
type PingState = 'checking' | 'ok' | 'failed'

export function App(): React.JSX.Element {
  const [view, setView] = useState<View>('chat')
  const [state, setState] = useState<PingState>('checking')
  const [runtime, setRuntime] = useState('checking')
  const [shortcut, setShortcut] = useState<ShortcutState | null>(null)
  // null = still loading; empty = first run, show the onboarding wizard.
  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  const setSessions = useSetAtom(sessionsAtom)
  const setActiveId = useSetAtom(activeSessionIdAtom)

  async function refreshChannels(): Promise<void> {
    try {
      setChannels(await window.nioma.channels.list())
    } catch {
      setChannels([])
    }
  }

  useEffect(() => {
    void refreshChannels()
  }, [])

  // Global shortcuts: Cmd/Ctrl+N new session, Cmd/Ctrl+, settings, Esc stop.
  useEffect(() => {
    async function newSession(): Promise<void> {
      try {
        const session = await window.nioma.session.create()
        setSessions(await window.nioma.session.list())
        setActiveId(session.id)
        setView('chat')
      } catch (cause) {
        console.error(cause)
      }
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (event.isComposing) return
      const mod = event.metaKey || event.ctrlKey

      if (mod && event.key.toLowerCase() === 'n') {
        event.preventDefault()
        void newSession()
        return
      }
      if (mod && event.key === ',') {
        event.preventDefault()
        setView((current) => (current === 'settings' ? 'chat' : 'settings'))
        return
      }
      if (event.key === 'Escape' && !mod && view === 'chat') {
        // No-op when idle; the runtime ignores cancel without an active run.
        void window.nioma.agent.stop().catch(() => undefined)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [setSessions, setActiveId, view])

  useEffect(() => {
    let cancelled = false

    window.nioma
      .ping()
      .then((value) => {
        if (!cancelled) setState(value === 'pong' ? 'ok' : 'failed')
      })
      .catch(() => {
        if (!cancelled) setState('failed')
      })

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    window.nioma
      .runtimeState()
      .then((value) => {
        if (!cancelled) setRuntime(value.status)
      })
      .catch(() => {
        if (!cancelled) setRuntime('failed')
      })

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    window.nioma
      .shortcutState()
      .then((value) => {
        if (!cancelled) setShortcut(value)
      })
      .catch(() => {
        if (!cancelled) setShortcut(null)
      })

    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className={`dot ${state}`} />
          <span>Nioma</span>
        </div>

        <nav className="nav">
          <button
            type="button"
            className={view === 'chat' ? 'nav-item active' : 'nav-item'}
            onClick={() => setView('chat')}
          >
            对话
          </button>
          <button
            type="button"
            className={view === 'settings' ? 'nav-item active' : 'nav-item'}
            onClick={() => setView('settings')}
            title="设置 (⌘,)"
          >
            设置
          </button>
        </nav>

        <ProjectList />

        <SessionList />

        <div className="runtime">runtime: {runtime}</div>
        {shortcut?.registered ? (
          <div className="runtime">全局唤起: {shortcut.accelerator.replace('Alt+', '⌥')}</div>
        ) : null}
      </aside>

      <main className="content">
        {view === 'chat' ? (
          channels !== null && channels.length === 0 ? (
            <OnboardingView onDone={() => void refreshChannels()} />
          ) : (
            <div className="workspace">
              <ChatView />
              <FilePanel />
            </div>
          )
        ) : (
          <SettingsView />
        )}
      </main>
    </div>
  )
}
