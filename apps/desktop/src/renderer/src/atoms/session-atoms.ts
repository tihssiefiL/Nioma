import { atom, type Getter, type Setter } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import type { McpSessionChoice, SessionInfo, SessionMode, SessionScope } from '@nioma/protocol'
import { updateSessionChat } from './chat-atoms'
import { draftsAtom } from './ui-atoms'
import { newDraftKey, persistDraft } from '../lib/composer-drafts'
import { markLoaded } from '../lib/chat-reducer'
import { startupSelection } from '../lib/startup-restore'
import { activeProjectIdAtom, projectsAtom } from './project-atoms'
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

/** Sidebar top-left switch: Agent（项目 + 当前项目会话）vs Chat（通用会话）。
 *  初值来自 preload 首帧带下来的视图记忆：上次停在 Chat 就回到 Chat；
 *  首次安装没有记忆时默认落在 Chat（无项目也能直接开始对话）。 */
export const modeAtom = atom<SessionMode>(startupSelection()?.mode ?? 'chat')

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

/** 创建请求的核心三要素：模式、范围与（项目会话时的）项目 ID。 */
interface CreateSessionRequest {
  mode: SessionMode
  scope: SessionScope
  projectId?: string
}

/**
 * 三个创建入口（通用助手 / 项目会话 / Chat）共用的一条落盘路径：带上首轮前的
 * 草稿，创建后刷新列表、选中新会话，并把「新对话」草稿迁移到新会话的桶里。
 */
async function createSessionWith(
  get: Getter,
  set: Setter,
  request: CreateSessionRequest,
): Promise<SessionInfo | null> {
  const { mode, scope, projectId } = request
  try {
    set(sessionHintAtom, null)
    // 首轮前的草稿按标签分桶：通用（Chat）与项目（Agent）各自记一份。
    const draftTab: SessionMode = scope === 'general' ? 'chat' : 'agent'
    const draft = get(draftChannelAtom)[draftTab]
    const draftMcp = get(draftMcpAtom)[draftTab]
    const draftPins = get(draftSkillPinsAtom)
    const draftPlugins = get(draftPluginPinsAtom)
    const draftExpert = get(draftExpertAtom)
    const session = await window.nioma.session.create({
      mode,
      scope,
      ...(scope === 'project' && projectId ? { projectId } : {}),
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
    const pendingKey = newDraftKey(scope, projectId)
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
}

/** 项目行的加号：显式指定项目，不能回退到首个项目或当前活动项目。 */
export const createProjectSessionAtom = atom(
  null,
  async (get, set, projectId: string): Promise<SessionInfo | null> => {
    // 先切到该项目：新会话建好后，侧栏与对话区都在这个项目的上下文里。
    set(modeAtom, 'agent')
    set(activeProjectIdAtom, projectId)
    return createSessionWith(get, set, {
      mode: 'agent',
      scope: 'project',
      projectId,
    })
  },
)

/**
 * 当前标签选中的项目：必须仍在项目列表里。
 *
 * 新建项目会话只认它，不回退到首个项目，也不用「记忆里的项目 ID」。
 */
async function resolveCreateProjectId(get: Getter): Promise<string | null> {
  const selected = get(activeProjectIdAtom)
  if (!selected) return null
  const known = get(projectsAtom)
  const list =
    known.length > 0
      ? known
      : await Promise.resolve()
          .then(() => window.nioma.projects.list())
          .catch(() => [])
  return list.some((project) => project.id === selected) ? selected : null
}

/**
 * 统一的新建动作：侧栏「＋」、菜单与 ⌘N / Ctrl+N 共用。
 *
 * - Chat 标签：固定新建通用助手（general + agent + 工具自动），不受记忆的项目 ID 影响；
 * - Agent 标签：绑定当前选中的项目；没有有效项目时不静默选首个项目，
 *   只给出提示，由界面展示「导入项目」与「切到 Chat」入口。
 */
export const createSessionAtom = atom(null, async (get, set): Promise<SessionInfo | null> => {
  if (get(modeAtom) === 'chat') {
    return createSessionWith(get, set, { mode: 'agent', scope: 'general' })
  }
  const projectId = await resolveCreateProjectId(get)
  if (!projectId) {
    set(sessionHintAtom, '先在左侧导入并选择项目；也可以切到 Chat 新建通用对话。')
    return null
  }
  return createSessionWith(get, set, { mode: 'agent', scope: 'project', projectId })
})