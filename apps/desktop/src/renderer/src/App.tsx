import { useEffect, useState } from 'react'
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

        <div className="runtime">runtime: {runtime}</div>
      </aside>

      <main className="content">
        {view === 'chat' ? (
          <section className="placeholder">
            <h1>开始一个任务</h1>
            <p>先在「设置 → 模型配置」添加一个渠道，然后回到这里发消息。</p>
            <p className="muted">
              M1 正在接入 Agent 对话，当前版本验证了主进程、Runtime 与配置链路。
            </p>
          </section>
        ) : (
          <SettingsView />
        )}
      </main>
    </div>
  )
}
