import { atom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import type { McpSessionChoice, SessionInfo, SessionMode } from '@nioma/protocol'
import { updateSessionChat } from './chat-atoms'
import { draftsAtom } from './ui-atoms'
import { newDraftKey, persistDraft } from '../lib/composer-drafts'
import { markLoaded } from '../lib/chat-reducer'
import { pickActiveProject } from '../lib/project-groups'
import { startupSelection } from '../lib/startup-restore'
import { activeProjectIdAtom } from './project-atoms'
import { draftPluginPinsAtom } from './plugin-atoms'

export const sessionsAtom = atom<SessionInfo[]>([])

/**
 * 用户主动**展开**过子会话的父会话 id。
 *
 * 存展开而不是收起：子会话默认收起，所以「新出现的父会话」应当在收起状态。
 * 存收起集合的话，每新增一个父会话都会默认展开，列表只会越来越长。
 *
 * 放 localStorage 而不是 ui.json：只有渲染层读它，主进程不需要知道，也就省了
 * 一次 IPC 与磁盘往返（与侧栏状态样式同一取舍）。删除会话后留下的陈旧 id 只是
 * 永不命中，不影响显示。
 */
export const expandedSessionParentsAtom = atomWithStorage<string[]>(
  'nioma.sessionParentsExpanded',
  [],
)
export const activeSessionIdAtom = atom<string | null>(null)

/** Sidebar top-left switch: Agent (project-bound, tools) vs Chat (pure talk).
 *  初值来自 preload 首帧带下来的视图记忆：上次停在 Chat 就回到 Chat，
 *  否则启动后第一眼会被强制拽回 Agent，模式也得自己再切一次。 */
export const modeAtom = atom<SessionMode>(startupSelection()?.mode ?? 'agent')

/** Inline hint shown under the session header (e.g. agent without a project). */
export const sessionHintAtom = atom<string | null>(null)

/**
 * Channel picked before a session exists (composer model picker). A session is
 * only created on the first send, so the choice has to live outside it; it is
 * consumed when the session is created and never leaks into existing sessions.
 */
export interface DraftSelection {
  channelId: string
  modelId?: string
}

export const draftChannelAtom = atom<Partial<Record<SessionMode, DraftSelection>>>({})

/**
 * MCP choice picked before a session exists, mirroring the channel draft: the
 * composer shows it, and the first send creates the session with it.
 */
export const draftMcpAtom = atom<Partial<Record<SessionMode, McpSessionChoice>>>({})

/** 技能指定是 Agent 专属能力，首轮前暂存在这里，首次发送随 session.create 落盘。
 *  与 draftMcp 不同：chat 模式没有技能，所以不需要按 mode 分桶。 */
export const draftSkillPinsAtom = atom<string[]>([])

/**
 * 首轮前选中的顾问。
 *
 * 新项目还没有会话时，输入框里已经能选顾问（它只是把选择写回会话）；
 * 没有地方存的话那一下点击就是空的。与技能同理：只为 Agent 会话存在，不按 mode 分桶。
 */
export const draftExpertAtom = atom<string | null>(null)

/** Single creation path for the sidebar "+" and Cmd/Ctrl+N. Agent sessions
 *  must bind a project; chat sessions never do. Returns the new session so
 *  callers (e.g. first-send auto-create) can address it directly. */
export const createSessionAtom = atom(null, async (get, set): Promise<SessionInfo | null> => {
  const mode = get(modeAtom)
  let projectId = ''
  if (mode === 'agent') {
    const projects = await window.nioma.projects.list()
    // 归档项目不在侧栏最近列表，新会话不该默默落到里面去。
    projectId = get(activeProjectIdAtom) ?? pickActiveProject(projects)?.id ?? ''
    if (!projectId) {
      set(sessionHintAtom, 'Agent 会话必须绑定项目：先在左侧「项目」区点 + 导入目录')
      return null
    }
  }
  try {
    set(sessionHintAtom, null)
    const draft = get(draftChannelAtom)[mode]
    const draftMcp = get(draftMcpAtom)[mode]
    const draftPins = get(draftSkillPinsAtom)
    const draftPlugins = get(draftPluginPinsAtom)
    const draftExpert = get(draftExpertAtom)
    const session = await window.nioma.session.create({
      mode,
      projectId: projectId || undefined,
      channelId: draft?.channelId,
      modelId: draft?.modelId,
      ...(draftMcp ? { mcp: draftMcp } : {}),
      ...(mode === 'agent' && draftPins.length > 0 ? { skillPins: draftPins } : {}),
      ...(mode === 'agent' && draftPlugins.length > 0 ? { plugins: draftPlugins } : {}),
      ...(mode === 'agent' && draftExpert ? { expertId: draftExpert } : {}),
    })
    // 草稿已随会话落盘，清空避免带进下一个新会话。
    if (draftPins.length > 0) set(draftSkillPinsAtom, [])
    if (draftPlugins.length > 0) set(draftPluginPinsAtom, [])
    if (draftExpert) set(draftExpertAtom, null)
    set(sessionsAtom, await window.nioma.session.list())
    set(activeSessionIdAtom, session.id)
    // Brand-new session: nothing on disk to backfill, so the chat pane must
    // not sit behind a misleading "loading" hint.
    updateSessionChat(session.id, markLoaded)
    // 「新对话」里已经写好的草稿跟着用户走进这个会话：侧栏 + 和首次发送都经过
    // 这里，否则它会留在那个已经不再显示的桶里，重启后再以一种没人预期的
    // 方式冒出来。
    const pendingKey = newDraftKey(mode)
    const pendingDraft = get(draftsAtom)[pendingKey] ?? ''
    if (pendingDraft) {
      set(draftsAtom, (previous) => ({
        ...previous,
        [pendingKey]: '',
        [session.id]: pendingDraft,
      }))
      persistDraft(session.id, pendingDraft)
      persistDraft(pendingKey, '')
    }
    return session
  } catch (cause) {
    set(sessionHintAtom, cause instanceof Error ? cause.message : '新建会话失败')
    return null
  }
})