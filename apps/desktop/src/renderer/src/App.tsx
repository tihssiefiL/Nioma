import { useEffect, useState } from 'react'
import { ChatView } from './components/ChatView'
import { FilePanel } from './components/FilePanel'
import { ProjectList } from './components/ProjectList'
import { SessionList } from './components/SessionList'
import { SettingsView } from './components/SettingsView'

type View = 'chat' | 'settings'
type PingState = 'checking' | 'ok' | 'failed'

export function App(): React.JSX.Element {
  const [view, setView] = useState<View>('chat')
  const [state, setState] = useState<PingState>('checking')
  const [runtime, setRuntime] = useState('checking')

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
          >
            设置
          </button>
        </nav>

        <ProjectList />

        <SessionList />

        <div className="runtime">runtime: {runtime}</div>
      </aside>

      <main className="content">
        {view === 'chat' ? (
          <div className="workspace">
            <ChatView />
            <FilePanel />
          </div>
        ) : (
          <SettingsView />
        )}
      </main>
    </div>
  )
}
