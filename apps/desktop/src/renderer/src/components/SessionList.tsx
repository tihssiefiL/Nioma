import { useEffect } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { activeSessionIdAtom, sessionsAtom } from '../atoms/session-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'

export function SessionList(): React.JSX.Element {
  const [sessions, setSessions] = useAtom(sessionsAtom)
  const activeId = useAtomValue(activeSessionIdAtom)
  const setActiveId = useSetAtom(activeSessionIdAtom)

  async function refresh(): Promise<void> {
    try {
      const list = await window.nioma.session.list()
      setSessions(list)
      setActiveId((current) => current ?? list[0]?.id ?? null)
    } catch {
      setSessions([])
    }
  }

  useEffect(() => {
    void refresh()
    // Titles auto-update after the first turn; keep the list in sync.
    return subscribeAgentEvents((event) => {
      if (event.type === 'run.finished') void refresh()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function create(): Promise<void> {
    try {
      const session = await window.nioma.session.create()
      setSessions(await window.nioma.session.list())
      setActiveId(session.id)
    } catch (cause) {
      console.error(cause)
    }
  }

  async function remove(id: string): Promise<void> {
    if (!window.confirm('删除这个会话？对话记录文件会保留在磁盘上。')) return
    try {
      await window.nioma.session.remove(id)
      const list = await window.nioma.session.list()
      setSessions(list)
      if (activeId === id) setActiveId(list[0]?.id ?? null)
    } catch (cause) {
      console.error(cause)
    }
  }

  return (
    <section className="projects">
      <header className="projects-header">
        <span>会话</span>
        <button type="button" className="ghost" onClick={() => void create()} title="新建会话 (⌘N)">
          +
        </button>
      </header>

      {sessions.length === 0 ? (
        <p className="muted projects-empty">还没有会话。</p>
      ) : (
        <ul className="project-list">
          {sessions.map((session) => (
            <li
              key={session.id}
              className={session.id === activeId ? 'project-item active' : 'project-item'}
            >
              <button
                type="button"
                className="project-name"
                onClick={() => setActiveId(session.id)}
                title={session.title}
              >
                {session.title}
              </button>
              {session.id !== 'default' ? (
                <button
                  type="button"
                  className="ghost project-remove"
                  onClick={() => void remove(session.id)}
                >
                  ×
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}