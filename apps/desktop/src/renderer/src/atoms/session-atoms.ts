import { atom } from 'jotai'
import type { SessionInfo, SessionMode } from '@nioma/protocol'
import { updateSessionChat } from './chat-atoms'
import { markLoaded } from '../lib/chat-reducer'
import { activeProjectIdAtom } from './project-atoms'

export const sessionsAtom = atom<SessionInfo[]>([])
export const activeSessionIdAtom = atom<string | null>(null)

/** Sidebar top-left switch: Agent (project-bound, tools) vs Chat (pure talk). */
export const modeAtom = atom<SessionMode>('agent')

/** Inline hint shown under the session header (e.g. agent without a project). */
export const sessionHintAtom = atom<string | null>(null)

/** Single creation path for the sidebar "+" and Cmd/Ctrl+N. Agent sessions
 *  must bind a project; chat sessions never do. Returns the new session so
 *  callers (e.g. first-send auto-create) can address it directly. */
export const createSessionAtom = atom(null, async (get, set): Promise<SessionInfo | null> => {
  const mode = get(modeAtom)
  let projectId = ''
  if (mode === 'agent') {
    const projects = await window.nioma.projects.list()
    projectId = get(activeProjectIdAtom) ?? projects[0]?.id ?? ''
    if (!projectId) {
      set(sessionHintAtom, 'Agent 会话必须绑定项目：先在左侧「项目」区点 + 导入目录')
      return null
    }
  }
  try {
    set(sessionHintAtom, null)
    const session = await window.nioma.session.create({
      mode,
      projectId: projectId || undefined,
    })
    set(sessionsAtom, await window.nioma.session.list())
    set(activeSessionIdAtom, session.id)
    // Brand-new session: nothing on disk to backfill, so the chat pane must
    // not sit behind a misleading "loading" hint.
    updateSessionChat(session.id, markLoaded)
    return session
  } catch (cause) {
    set(sessionHintAtom, cause instanceof Error ? cause.message : '新建会话失败')
    return null
  }
})