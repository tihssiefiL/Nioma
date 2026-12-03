import { useEffect, useState } from 'react'

type PingState = 'checking' | 'ok' | 'failed'

export function App(): React.JSX.Element {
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

  const label = state === 'ok' ? 'IPC ready' : state === 'failed' ? 'IPC failed' : 'IPC checking'

  return (
    <main className="shell">
      <div className="brand">
        <span className={`dot ${state}`} />
        <span>Nioma</span>
      </div>
      <h1>本地优先的桌面 Agent</h1>
      <p className="subtitle">M0 scaffold · Electron + React + TypeScript</p>
      <div className="status">
        <code>app:ping</code>
        <span>{label}</span>
        <span>runtime: {runtime}</span>
      </div>
    </main>
  )
}
