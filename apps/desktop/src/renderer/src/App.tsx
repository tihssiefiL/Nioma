import { useEffect, useState } from 'react'
import { useAtom, useSetAtom } from 'jotai'
import type { ChannelPublic, ShortcutState } from '@nioma/protocol'
import { activeSessionIdAtom, sessionsAtom } from './atoms/session-atoms'
import { themeModeAtom } from './atoms/ui-atoms'
import { ChatView } from './components/ChatView'
import { FilePanel } from './components/FilePanel'
import { OnboardingView } from './components/OnboardingView'
import { ProjectList } from './components/ProjectList'
import { SessionList } from './components/SessionList'
import { SettingsView } from './components/SettingsView'
import { applyTheme, watchSystemTheme } from './lib/theme'

type View = 'chat' | 'settings'
type PingState = 'checking' | 'ok' | 'failed'

function GearIcon(): React.JSX.Element {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  )
}

export function App(): React.JSX.Element {
  const [view, setView] = useState<View>('chat')
  const [state, setState] = useState<PingState>('checking')
  const [runtime, setRuntime] = useState('checking')
  const [shortcut, setShortcut] = useState<ShortcutState | null>(null)
  // null = still loading; empty = first run, show the onboarding wizard.
  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  const [themeMode] = useAtom(themeModeAtom)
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

  // Apply the selected theme; in system mode follow OS appearance changes.
  useEffect(() => {
    applyTheme(themeMode)
    if (themeMode !== 'system') return
    return watchSystemTheme(() => applyTheme('system'))
  }, [themeMode])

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

  // Settings is a dedicated full-window page with its own navigation.
  if (view === 'settings') {
    return <SettingsView onBack={() => setView('chat')} />
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className={`dot ${state}`} />
          <span>Nioma</span>
        </div>

        <ProjectList />

        <SessionList />

        <div className="sidebar-footer">
          <button
            type="button"
            className="icon-button"
            aria-label="设置"
            title="设置 (⌘,)"
            onClick={() => setView('settings')}
          >
            <GearIcon />
          </button>
          <div className="sidebar-status">
            <div className="runtime">runtime: {runtime}</div>
            {shortcut?.registered ? (
              <div className="runtime">全局唤起: {shortcut.accelerator.replace('Alt+', '⌥')}</div>
            ) : null}
          </div>
        </div>
      </aside>

      <main className="content">
        {channels !== null && channels.length === 0 ? (
          <OnboardingView onDone={() => void refreshChannels()} />
        ) : (
          <div className="workspace">
            <ChatView />
            <FilePanel />
          </div>
        )}
      </main>
    </div>
  )
}