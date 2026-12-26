import { ExecutionDetails } from './ExecutionDetails'
import { ChatComposer, type ComposerLock } from './ChatComposer'
import { atomWithStorage } from 'jotai/utils'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { useStore, useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  ChangedFile,
  ChannelPublic,
  FileNode,
  RevertFilePlan,
  SelectionQuote,
  SessionScope,
  SessionToolMode,
  ToolStep,
} from '@nioma/protocol'
import { AUTO_ALL_SIGNATURE, clampSelectionQuoteText, MAX_SELECTION_QUOTES, MAX_SELECTION_QUOTE_CHARS, sessionScopeOf } from '@nioma/protocol'
import { getSessionChat, updateSessionChat, type ChatMessage, type ChatStatus } from '../atoms/chat-atoms'
import { activeChatAtom } from '../atoms/active-chat'
import { turnQueuesAtom } from '../atoms/turn-queues'
import {
  adoptPendingTurn,
  appendUserTurn,
  applyHistory,
  cancelPendingTurn,
  markConsulting,
  markLoaded,
  replaceWithHistory,
  setSendError,
  updateTurnChanges,
} from '../lib/chat-reducer'
import { DownloadIcon, FolderIcon, PluginsIcon, SearchIcon } from '../ui/icons'
import { Button, Tooltip, confirm, notify, type MenuItem } from '../ui'
import { pickChannelModel } from '@nioma/protocol'
import type { McpSessionChoice } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import {
  activeSessionIdAtom,
  createSessionAtom,
  draftChannelAtom,
  draftExpertAtom,
  draftMcpAtom,
  draftSkillPinsAtom,
  modeAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import { bumpGrantsRevision, grantsRevisionAtom, pendingInteractionsAtom } from '../atoms/interaction-atoms'
import {
  draftsAtom,
  inlineFilesAtom,
  sidePanelTabAtom,
  clampMessageNavMinCount,
  focusTurnAtom,
  messageNavEnabledAtom,
  messageNavMinCountAtom,
  mergeComposerDraftAtom,
  type PickedElementDraft,
  searchOpenAtom,
  searchQuerySeedAtom,
  sidePanelCollapsedAtom,
  executionDetailTargetAtom,
  executionAnchorAtom,
} from '../atoms/ui-atoms'
import { sessionPickedDraftsAtom, removeSessionPickedElementAtom, updateSessionPickedNoteAtom } from '../atoms/picked-drafts'
import { libraryRunRequestAtom, type LibraryRunRequest } from '../atoms/library-atoms'
import { trackLibraryRun } from '../lib/library-run-tracker'
import { addSessionQuoteDraftAtom, clearSessionQuoteDraftsAtom, quoteDraftsPayload, removeSessionQuoteDraftAtom, sessionQuoteDraftsAtom } from '../atoms/quote-drafts'
import { MessageFiles } from './MessageFiles'
import { folderTargetAtom } from '../lib/folder-reveal'
import { externalMessagePaths, type MessagePath } from '../lib/message-paths'
import {
  activePreviewIdAtom,
  projectPreviewTab,
  attachmentPreviewTab,
  referencePreviewTab,
  generatedPreviewTab,
  openPreviewTabAtom,
} from '../atoms/preview-atoms'
import { changedFilePreviewTab } from '../lib/change-preview'
import { openPreviewTabWithSystem, revealPreviewTabInFileManager } from '../lib/preview-actions'
import { useGeneratedRoot } from '../lib/use-generated-root'
import { mcpSnapshotAtom, refreshMcpAtom } from '../atoms/mcp-atoms'
import { refreshSkillsAtom, skillsSnapshotAtom } from '../atoms/skill-atoms'
import {
  draftPluginPinsAtom,
  pluginSnapshotAtom,
  refreshPluginsAtom,
  setSessionPlugins,
} from '../atoms/plugin-atoms'
import { SessionTaskPanel } from './SessionTaskPanel'
import { MessageNav } from './MessageNav'
import { MessageAvatar } from './MessageAvatar'
import { composerDraftKey, persistDraft } from '../lib/composer-drafts'
import { scopeInTab, scopeOfTab, tabOfSession, toolsModeOf, toolsOnFor } from '../lib/session-tab'
import { interactionSessionId } from '../lib/session-status'
import { clampScrollTop, flushScroll, isNearBottom, rememberScrollPosition, scrollPositionFor } from '../lib/session-scroll'
import { formatIpcError } from '../lib/ipc-error'
import { pushMessage } from '../atoms/message-atoms'
import { notifyAttachmentsChanged, subscribeAttachmentsChanged } from '../lib/attachments'
import { flattenTree, mergeMentionTrees, resolveMentions, type FlatEntry } from '../lib/mentions'
import { Markdown, StreamingMarkdown } from './Markdown'
import { TurnDeliverables, TurnInteractions, statusLabel } from './TurnMeta'
import { TurnOutcomeBadge } from './TurnOutcomeBadge'
import { TurnDelegationSummary } from './TurnDelegationSummary'
import { ChangeItems, TurnChanges } from './ChangeItems'
import { RevertConflictDialog } from './RevertConflictDialog'
import { ThinkingStepsFlow, TurnClock } from './ToolActivity'
import { SelectionToolbar, type SelectionSnapshot } from './SelectionToolbar'
import { ComposerQuoteChip, MessageQuotes } from './QuoteViews'
import {
  AlertIcon,
  ChatWelcome,
  CheckIcon,
  CopyIcon,
  ForkIcon,
  QuoteIcon,
  RewindIcon,
} from './ChatChrome'
import { type InlineFile, expandFiles, draftFileRefs, restoreInlineFiles } from '../lib/composer-files'
import { AttachmentLightbox } from './AttachmentLightbox'
import { resolveExpertMention } from '../lib/expert-mention'
import { SessionGrants } from './SessionGrants'
import { HandoffDialog } from './HandoffDialog'
import { formatDateTime, formatDurationMs } from '../lib/relative-time'

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_STEPS: ToolStep[] = []
/** 长会话首屏只挂载最近一批历史消息；向上滚动或点击按钮按批加载更早内容。 */
const INITIAL_HISTORY_MESSAGES = 80
/**
 * 乐观回显的临时轮次号序号。
 *
 * 只在发送结果回来前存在：发送结果带回真实 runId 后由 adoptPendingTurn 换掉，
 * 所以只需要在同一个窗口里不重复（序号足够）。
 */
let pendingTurnSeq = 0

const verificationAtom = atomWithStorage<Record<string, string[]>>('nioma.verification', {}, undefined, { getOnInit: true })

export function ChatView(): React.JSX.Element {
  // Per-session chat state: switching sessions renders the cached
  // conversation instantly, and background sessions keep accumulating
  // events tracked by run start/finish so nothing bleeds across panes.
  const chat = useAtomValue(activeChatAtom)
  const messages = chat?.messages ?? EMPTY_MESSAGES
  const status = chat?.status ?? 'idle'
  /**
   * 流式输出时只有最后一条助手消息在变化：把它与已完成历史分离，历史数组
   * 引用在增量期间保持不变，历史列表组件因此完全跳过重渲染；已完成消息对象
   * 由 reducer 保持引用不变，切片只在历史真正变化时更新。
   */
  const streamingLast =
    messages.length > 0 && messages[messages.length - 1]?.status === 'streaming'
      ? messages[messages.length - 1]!
      : null
  const historyCacheRef = useRef<{
    length: number
    last: ChatMessage | undefined
    items: ChatMessage[]
  }>({ length: -1, last: undefined, items: EMPTY_MESSAGES })
  let historyMessages = messages
  if (streamingLast) {
    const completedLength = messages.length - 1
    const cache = historyCacheRef.current
    const lastCompleted = completedLength > 0 ? messages[completedLength - 1] : undefined
    if (cache.length !== completedLength || cache.last !== lastCompleted) {
      cache.items = messages.slice(0, completedLength)
      cache.length = completedLength
      cache.last = lastCompleted
    }
    historyMessages = cache.items
  }
  /**
   * 历史窗口起点：null 表示跟随最新一批（随新消息自动滑动）；数字表示用户
   * 已加载更早消息后的固定起点（新消息只追加，不挤掉顶部已读内容）。
   */
  const [historyStart, setHistoryStart] = useState<number | null>(null)
  const effectiveStart =
    historyStart === null
      ? Math.max(0, historyMessages.length - INITIAL_HISTORY_MESSAGES)
      : Math.min(Math.max(0, historyStart), historyMessages.length)
  const visibleHistory = useMemo(
    () => (effectiveStart === 0 ? historyMessages : historyMessages.slice(effectiveStart)),
    [historyMessages, effectiveStart],
  )
  const hiddenHistoryCount = effectiveStart
  /** 每条消息所属的轮次序号（从 1 开始）；划词引用时随来源一起记下。 */
  const turnNumbers = useMemo(() => {
    const map = new Map<string, number>()
    let ordinal = 0
    for (const message of historyMessages) {
      if (message.role !== 'user') continue
      ordinal += 1
      if (message.turnId) map.set(message.turnId, ordinal)
    }
    return map
    // streaming 助手不产生新的用户轮次；历史数组引用在流式期间保持不变。
  }, [historyMessages])
  /** Manual or automatic summarization: the model is busy rewriting history,
   * so the composer is locked even when the run itself is idle. */
  const compacting = chat?.compacting ?? false
  const error = chat?.error ?? ''
  /** 本轮正等顾问建议：咨询阶段没有 run，这是唯一能说明在等什么的信号。 */
  const consulting = chat?.consulting ?? null
  const toolSteps = chat?.toolSteps ?? EMPTY_STEPS
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const setActiveSessionId = useSetAtom(activeSessionIdAtom)
  const sessions = useAtomValue(sessionsAtom)
  const setSessions = useSetAtom(sessionsAtom)
  const setMode = useSetAtom(modeAtom)
  const [libraryRunRequest, setLibraryRunRequest] = useAtom(libraryRunRequestAtom)
  const activeSession = sessions.find((session) => session.id === activeSessionId)
  /**
   * 执行子会话不接受追加指令（与主进程的守卫同一条规则）。
   *
   * 界面先拦一道是为了让原因可见：否则用户打完一段字、点发送才收到一条报错。
   * 真正的判定仍在主进程，渲染层不是安全边界。
   */
  const childLocked =
    activeSession?.origin === 'child' && activeSession.childWriteScope === 'project-write'
  /** 只读子会话（专家评估等）保留输入，仅提示追问结果的作用域。 */
  const readonlyChild =
    activeSession?.origin === 'child' && activeSession.childWriteScope === 'readonly'
  // 与 SessionList 的「返回来源」同一套查找：来源会话可能已被移除。
  const childParent =
    activeSession?.origin === 'child' && activeSession.parentSessionId
      ? sessions.find((session) => session.id === activeSession.parentSessionId)
      : undefined
  const composerLock: ComposerLock | null = childLocked
    ? {
        message:
          childParent?.flow === 'analysis'
            ? '执行子会话不接受追加指令。如需调整任务，请修改执行计划并重新确认。'
            : '此子会话由主会话派发，不接受追加指令。如需追问或调整任务，请返回主会话。',
        ...(childParent
          ? {
              back: {
                label: childParent.flow === 'analysis' ? '返回需求分析' : '返回主会话',
                onClick: () => setActiveSessionId(childParent.id),
              },
            }
          : {}),
      }
    : null
  const mode = useAtomValue(modeAtom)
  const createSession = useSetAtom(createSessionAtom)
  // Blocks a second send while the start-run IPC is still in flight and the
  // session status has not flipped to 'streaming' yet.
  const sendingRef = useRef(false)
  // Composer draft follows the conversation: the text shares its bucket key
  // with the attachment chips below, so switching panes never carries a
  // half-written prompt — or an @reference that only exists in the previous
  // project — into the next conversation. A session that does not exist yet
  // drafts under `new:<mode>`, which keeps Agent and Chat apart.
  const setDrafts = useSetAtom(draftsAtom)
  /** 把没发出去的文本放回草稿桶（目标桶已有内容时不覆盖）。 */
  const mergeDraft = useSetAtom(mergeComposerDraftAtom)
  // The active session lags one frame behind a mode flip (SessionList re-selects
  // the visible session in an effect), so only a session that actually belongs
  // to this mode may own the composer — otherwise the Agent/Chat switch would
  // briefly paint the other mode's draft into the box.
  const draftSessionId =
    activeSession && tabOfSession(activeSession) === mode ? activeSession.id : null
  /** Write one bucket explicitly: callers that clear after an await must not
   *  depend on whichever conversation is active by then. Every bucket persists,
   *  including `new:<mode>` — a prompt typed before any session exists has to
   *  come back after a restart too. */
  function writeDraft(key: string, value: string): void {
    setDrafts((previous) => ({ ...previous, [key]: value }))
    persistDraft(key, value, draftFileRefs(value, store.get(inlineFilesAtom)[key] ?? []))
  }
  const store = useStore()
  useEffect(() => {
    if (!draftSessionId || store.get(inlineFilesAtom)[draftSessionId]) return
    const boot = window.nioma.ui?.bootstrap?.()
    const original = boot?.composerDrafts?.[draftSessionId]
    if (!original?.includes('@「')) return
    const saved = boot?.composerDraftFiles?.[draftSessionId]
    let cancelled = false
    void Promise.all([
      window.nioma.attachments.list(draftSessionId),
      window.nioma.references.list(draftSessionId),
    ]).then(([items, paths]) => {
      if (cancelled) return
      const restored = restoreInlineFiles(original, saved, items, paths)
      const current = store.get(draftsAtom)[draftSessionId] ?? ''
      const added = store.get(inlineFilesAtom)[draftSessionId] ?? []
      const refs = [...added, ...restored.filter(ref => !added.some(other => other.token === ref.token))]
      store.set(inlineFilesAtom, previous => ({ ...previous, [draftSessionId]: refs }))
      if (current.includes('@「')) persistDraft(draftSessionId, current, draftFileRefs(current, refs))
    }).catch(() => {
      if (!cancelled) notify.warn({ title: '无法恢复草稿引用，请检查会话文件' })
    })
    return () => { cancelled = true }
  }, [draftSessionId, store])
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  // Images reviewed in the lightbox; the snapshot keeps the strip that was
  // visible when it opened, so later removals cannot shift the paging index.
  const [gallery, setGallery] = useState<{ items: AttachmentInfo[]; index: number } | null>(null)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  /**
   * 完全自动模式：本会话是否不再询问任何审批。
   *
   * 真值源在主进程的 broker 里，这里只是它的镜像——切会话要重新读，
   * 从授权清单里撤回后也要跟着变，所以订阅 grantsRevision。
   */
  const [autoMode, setAutoMode] = useState(false)
  const [autoModeBusy, setAutoModeBusy] = useState(false)
  /** 通用会话的「工具：自动 / 关闭」切换中；避免重复提交。 */
  const [toolsBusy, setToolsBusy] = useState(false)
  /** 「转交到项目」弹窗（B1.2）：只对通用会话开放。 */
  const [handoffOpen, setHandoffOpen] = useState(false)

  /** 打开通用会话自己的工作目录（报告等产物）。路径由主进程按 sessionId 解析。 */
  async function openWorkspaceDir(): Promise<void> {
    if (!activeSessionId) return
    try {
      await window.nioma.session.openWorkspace(activeSessionId)
    } catch (cause) {
      notify.error({
        title: '无法打开工作目录',
        description: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }
  const grantsRevision = useAtomValue(grantsRevisionAtom)
  const runStartedAt = useRef<number | null>(null)
  /* --- @-mention picker state (agent mode with a bound project) --- */
  const projects = useAtomValue(projectsAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const activeProject = projects.find((item) => item.id === activeProjectId) ?? null
  /**
   * 当前标签的作用域（A3）：有属于本标签的会话就看会话的 scope，否则（空的新对话）
   * 看标签。标签与底层 mode 解耦：Chat 标签下都是 general 会话，Agent 标签下都是项目会话。
   */
  const scope: SessionScope =
    activeSession && tabOfSession(activeSession) === mode
      ? sessionScopeOf(activeSession)
      : scopeOfTab(mode)
  /** 通用会话（不绑定项目）：Chat 标签下的一切会话。 */
  const generalSession = scope === 'general'
  /** 当前会话是否带工具：通用会话可关闭；项目会话恒开；空的新对话默认开。 */
  const toolsOn =
    activeSession && tabOfSession(activeSession) === mode ? toolsOnFor(activeSession) : true
  const draftKey = composerDraftKey(draftSessionId, scope, activeProjectId)
  /**
   * 本次发言实际绑定的项目：通用会话或子会话锁定写权限时都不是项目上下文，
   * 自动验收、@ 项目引用、Git 等依赖项目的入口随之隐藏。
   */
  const project =
    scope === 'project' && !activeSession?.childWriteScope &&
    (!activeSession || activeSession.projectId === activeProject?.id)
      ? activeProject
      : null
  const mentionEnabled = scope === 'project' && activeProject !== null

  /** 会话级顾问：绑定后每轮先由这位专家给建议，单轮 `#专家` 仍然可以覆盖。 */
  const activeSessionInfo = sessions.find((item) => item.id === activeSessionId) ?? null
  // 还没有会话时（新项目刚导入）选择只能先存在草稿里：显示与落盘都以草稿为准，
  // 首次发送的 `session.create` 才会把它写进会话。
  const [draftExpertId, setDraftExpertId] = useAtom(draftExpertAtom)
  const sessionExpertId = activeSessionInfo ? (activeSessionInfo.expertId ?? null) : draftExpertId
  async function selectSessionExpert(expertId: string | null): Promise<void> {
    // 还没会话：先暂存，首次发送随创建请求一并落盘。相当于材料先备好。
    if (!activeSessionId) {
      setDraftExpertId(expertId)
      return
    }
    try {
      await window.nioma.session.setExpert(activeSessionId, expertId)
      // 已会话内明确选过：草稿上的旧意图不再成立，否则下一次新建会带上它。
      setDraftExpertId(null)
      setSessions(await window.nioma.session.list())
    } catch (failure) {
      // 绑定失败不阻塞输入：下一轮仍按原状态执行，但要告诉用户没生效。
      notify.error({
        title: '顾问设置未生效',
        description: failure instanceof Error ? failure.message : String(failure),
      })
    }
  }

  /* --- `#专家` 单轮引用：候选来自全局专家配置，发送时解析第一个 #名字 --- */
  const [expertOptions, setExpertOptions] = useState<Array<{ id: string; name: string }>>([])
  useEffect(() => {
    if (!toolsOn) return
    // 测试与旧宿主可能没有 analysis 命名空间：取不到就当没有候选，不影响发送。
    const listExperts = window.nioma.analysis?.experts?.list
    if (!listExperts) return
    let cancelled = false
    void listExperts()
      .then((list) => {
        if (!cancelled) setExpertOptions(list.map((item) => ({ id: item.id, name: item.name })))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [mode])

  // 改动文件点击直接在侧栏开预览：项目内走项目通道，生成目录走会话通道；
  // 归类不出来（返回 false）时 ChangeItems 回退到内联 diff。
  const generatedRoot = useGeneratedRoot(activeSessionId)
  const openPreview = useSetAtom(openPreviewTabAtom)
  const setSidePanelCollapsed = useSetAtom(sidePanelCollapsedAtom)
  const setFolder = useSetAtom(folderTargetAtom)
  const externalTokens = useMemo(() => historyMessages.filter(m => m.role === 'user' && m.text.includes('@"'))
    .map(m => m.text).join('\n'), [historyMessages])
  const [external, setExternal] = useState(new Map<string, MessagePath>())
  useEffect(() => {
    setExternal(new Map())
    if (!activeSessionId || scope !== 'project' || !externalTokens) return
    let version = 0
    const refresh = async () => {
      const request = ++version
      const roots = await window.nioma.references.list(activeSessionId).catch(() => [])
      const paths = await externalMessagePaths(activeSessionId, externalTokens, roots)
      if (request === version) setExternal(paths)
    }
    void refresh()
    const unsubscribe = subscribeAttachmentsChanged(activeSessionId, () => void refresh())
    return () => { version++; unsubscribe() }
  }, [activeSessionId, scope, externalTokens])

  function openMessageFile(entry: MessagePath | AttachmentInfo): void {
    if (!activeSessionId) return
    setSidePanelCollapsed(false)
    if ('id' in entry) {
      openPreview(attachmentPreviewTab(activeSessionId, entry.id, entry.name))
    } else if (entry.type === 'dir') {
      const scope = entry.source === 'project' ? project?.id : activeSessionId
      if (!scope) return
      store.set(activePreviewIdAtom, null)
      store.set(sidePanelTabAtom, 'files')
      setFolder({ source: entry.source, scope, path: entry.path, referenceId: entry.referenceId })
    } else if (entry.source === 'project' && project) {
      openPreview(projectPreviewTab(project.id, entry.path))
    } else if (entry.source === 'generated') {
      openPreview(generatedPreviewTab(activeSessionId, entry.path))
    } else if (entry.referenceId) {
      openPreview(referencePreviewTab(activeSessionId, entry.referenceId, entry.path, entry.name))
    }
  }

  function openChangedFile(file: ChangedFile): boolean {
    const tab = changedFilePreviewTab(file, {
      projectId: project?.id ?? null,
      projectRoot: project?.root,
      sessionId: activeSessionId,
      generatedRoot,
    })
    if (!tab) return false
    openPreview(tab)
    // 从对话区开预览时侧栏可能收着，不展开就看不到新标签。
    setSidePanelCollapsed(false)
    return true
  }

  /** 工具产出的生成文件（如页面截图）：点缩略图在侧栏打开。 */
  function openGeneratedFile(file: string): void {
    if (!activeSessionId) return
    openPreview(generatedPreviewTab(activeSessionId, file))
    setSidePanelCollapsed(false)
  }

  /** 行尾菜单：归类不出来的路径没有可操作的目标，返回空数组即不渲染菜单。 */
  const changedFileMenu = useCallback((file: ChangedFile): MenuItem[] => {
    const tab = changedFilePreviewTab(file, {
      projectId: project?.id ?? null,
      projectRoot: project?.root,
      sessionId: activeSessionId,
      generatedRoot,
    })
    if (!tab) return []
    return [
      { id: 'open', label: '用系统程序打开', onSelect: () => void openPreviewTabWithSystem(tab) },
      {
        id: 'reveal',
        label: '在文件管理器中显示',
        onSelect: () => void revealPreviewTabInFileManager(tab),
      },
    ]
  }, [project, activeSessionId, generatedRoot])
  const [fileTree, setFileTree] = useState<FileNode[]>([])
  // 会话生成目录（~/.nioma/sessions/<id>/generated）：与项目根不同源，但同样要能 @。
  const [generatedTree, setGeneratedTree] = useState<FileNode[]>([])
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // 点选的元素只带这一轮：发送后清掉，避免悄悄影响之后的对话。
  const [pickedDrafts, setPickedDrafts] = useAtom(sessionPickedDraftsAtom)
  // 划词引用的原文同样只带这一轮；按会话保存草稿，切会话互不串。
  const quoteDrafts = useAtomValue(sessionQuoteDraftsAtom)
  const addQuoteDraft = useSetAtom(addSessionQuoteDraftAtom)
  const removeQuoteDraft = useSetAtom(removeSessionQuoteDraftAtom)
  const clearQuotesForSession = useSetAtom(clearSessionQuoteDraftsAtom)

  /**
   * 草稿变化就重绘页面标注：单选一个、多选多个，序号随列表自动重排。
   * 放在这里而不是选元素的按钮里，是因为删除某一条也要重排序号。
   */
  useEffect(() => {
    const api = window.nioma?.page
    if (!api || typeof api.setAnnotations !== 'function' || !activeSessionId) return
    const items = pickedDrafts.map((draft) => ({
      selector: draft.element.selector,
      // 批注优先：badge 上直接显示「要改什么」，元素名只是兑底。
      label: draft.element.componentChain[0] ?? draft.element.tag,
      note: draft.note.trim() || undefined,
    }))
    // 打批注时每个按键都会变：防一下抖，避免标注覆盖层闪烁。
    const timer = window.setTimeout(() => {
      void api.setAnnotations(activeSessionId, items).catch(() => undefined)
    }, 200)
    return () => window.clearTimeout(timer)
  }, [pickedDrafts, activeSessionId])

  /** 清掉已选元素，同时抹掉页面上的标注（否则标记会一直留在页面上）。 */
  const clearPicked = async (): Promise<void> => {
    setPickedDrafts([])
    const api = window.nioma?.page
    if (api && typeof api.setAnnotations === 'function' && activeSessionId) {
      await api.setAnnotations(activeSessionId, []).catch(() => undefined)
    }
  }
  const removePickedDraft = useSetAtom(removeSessionPickedElementAtom)
  const updatePickedNote = useSetAtom(updateSessionPickedNoteAtom)
  // A running turn gets a visible clock on its card: a long silent stream is the
  // main reason people wonder whether anything is happening. The composer only
  // needs the tick, so it no longer prints its own copy next to the stop button.
  useEffect(() => {
    if (status !== 'streaming' && status !== 'running') {
      runStartedAt.current = null
      setElapsedSeconds(0)
      return
    }
    if (runStartedAt.current === null) runStartedAt.current = Date.now()
    const tick = (): void => {
      const started = runStartedAt.current
      if (started !== null) setElapsedSeconds(Math.floor((Date.now() - started) / 1000))
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [status])

  // 完全自动模式的开头：本会话是否免问。切会话、或被授权清单里撤掉后（revision 变化），
  // 都以主进程的 broker 为准重读一次——界面不自己维护第二份真相。
  useEffect(() => {
    if (!activeSessionId) {
      setAutoMode(false)
      return
    }
    let cancelled = false
    void window.nioma.agent
      .grants(activeSessionId)
      .then((grants) => {
        if (!cancelled) setAutoMode(grants.some((grant) => grant.signature === AUTO_ALL_SIGNATURE))
      })
      .catch(() => {
        if (!cancelled) setAutoMode(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId, grantsRevision])

  async function toggleAutoMode(): Promise<void> {
    if (!activeSessionId || autoModeBusy) return
    setAutoModeBusy(true)
    try {
      const next = await window.nioma.agent.setAutoMode(activeSessionId, !autoMode)
      setAutoMode(next)
      // 授权清单上的数字也要动：全自动本身就是清单里的一行。
      bumpGrantsRevision()
    } catch (cause) {
      notify.error({
        title: '完全自动模式没有保存',
        description: cause instanceof Error ? cause.message : undefined,
      })
    } finally {
      setAutoModeBusy(false)
    }
  }

  async function changeToolsMode(next: SessionToolMode): Promise<void> {
    if (!activeSession || !generalSession || toolsBusy) return
    if (next === toolsModeOf(activeSession)) return
    setToolsBusy(true)
    try {
      const updated = await window.nioma.session.setTools(activeSession.id, next)
      // 工具开关不改 scope，只替换会话对象：侧栏分组与选中态保持不动。
      setSessions((list) =>
        list.map((item) => (item.id === updated.id ? updated : item)),
      )
    } catch (cause) {
      notify.error({
        title: '工具模式没有切换',
        description: cause instanceof Error ? cause.message : String(cause),
      })
    } finally {
      setToolsBusy(false)
    }
  }

  useEffect(() => {
    if (!mentionEnabled || !activeProject) {
      setFileTree([])
      return
    }

    let cancelled = false
    const refresh = () => void window.nioma.files
      .tree(activeProject.id)
      .then((nodes) => {
        if (!cancelled) setFileTree(nodes)
      })
      .catch(() => {})
    refresh()
    const unsubscribe = window.nioma.files.onChanged(notice => {
      if (notice.projectId === activeProject.id) refresh()
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [mentionEnabled, activeProject])

  // 生成目录没有 FILE_PUSH 通道，轮次结束后主动重拉；树很小，代价可忽略。
  useEffect(() => {
    if (!mentionEnabled || !activeSessionId) {
      setGeneratedTree([])
      return
    }

    let cancelled = false
    void window.nioma.attachments
      .generatedTree(activeSessionId)
      .then((nodes) => {
        if (!cancelled) setGeneratedTree(nodes)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [mentionEnabled, activeSessionId, status])

  const { byPath } = useMemo(
    () =>
      mergeMentionTrees([
        flattenTree(fileTree, 'project'),
        flattenTree(generatedTree, 'generated'),
      ]),
    [fileTree, generatedTree],
  )
  const setSearchOpen = useSetAtom(searchOpenAtom)
  const setSearchQuerySeed = useSetAtom(searchQuerySeedAtom)

  /**
   * 划词工具条的「引用到输入框」：把选区落成一条引用草稿并聚焦输入框。
   * 超长选区按协议上限截断并提示；达到段数上限时不默默丢掉新选区。
   */
  function handleQuoteSelection(selection: SelectionSnapshot): void {
    const { text, truncated } = clampSelectionQuoteText(selection.text)
    if (!text) return
    const result = addQuoteDraft({
      text,
      ...(selection.role ? { role: selection.role } : {}),
      ...(selection.turnId ? { turnId: selection.turnId } : {}),
      ...(selection.turnNumber ? { turnNumber: selection.turnNumber } : {}),
    })
    if (result === 'limit') {
      pushMessage({
        tone: 'warn',
        text: `每轮最多引用 ${MAX_SELECTION_QUOTES} 段原文，先移除旧的再引用`,
      })
      return
    }
    if (result === 'duplicate') {
      pushMessage({ tone: 'info', text: '这段原文已经在引用列表里了' })
    } else if (truncated) {
      pushMessage({
        tone: 'info',
        text: `引用的内容较长，只保留了前 ${MAX_SELECTION_QUOTE_CHARS} 字`,
      })
    }
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      const end = node.value.length
      node.setSelectionRange(end, end)
    })
  }

  /** 划词工具条的「在对话中搜索」：用选区第一行作为关键词打开搜索弹层。 */
  function handleSearchSelection(text: string): void {
    const firstLine =
      text
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? ''
    const query = (firstLine || text.trim()).slice(0, 80)
    if (!query) return
    setSearchQuerySeed(query)
    setSearchOpen(true)
  }

  const [focusTurn, setFocusTurn] = useAtom(focusTurnAtom)
  const [exporting, setExporting] = useState(false)
  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  const [channelSaving, setChannelSaving] = useState(false)
  // A session is created lazily on the first send, so the picker keeps the
  // draft choice per mode and hands it to session.create.
  const [draftChannels, setDraftChannels] = useAtom(draftChannelAtom)
  const selectedChannel = useMemo(() => {
    if (!channels?.length) return null
    if (activeSession?.channelId) {
      return channels.find((channel) => channel.id === activeSession.channelId) ?? null
    }
    const preferred = draftChannels[mode]?.channelId
    if (preferred) {
      const match = channels.find((channel) => channel.id === preferred)
      if (match) return match
    }
    return channels[0] ?? null
  }, [activeSession?.channelId, channels, draftChannels, mode])
  // The model belongs to the channel's list; a stale id falls back to its first
  // model so the composer never shows a model the channel cannot run.
  const selectedModelId = useMemo(() => {
    if (!selectedChannel) return ''
    const bound = activeSession?.channelId === selectedChannel.id ? activeSession.modelId : ''
    const draft = draftChannels[mode]
    const preferred =
      bound || (draft?.channelId === selectedChannel.id ? (draft.modelId ?? '') : '')
    return pickChannelModel(selectedChannel.models, preferred)
  }, [selectedChannel, activeSession?.channelId, activeSession?.modelId, draftChannels, mode])
  // MCP servers come from the shared snapshot the settings page also writes, so
  // a server added there shows up here without a reload. The composer only needs
  // names/enabled to render the picker, never a connection.
  const mcpServers = useAtomValue(mcpSnapshotAtom).servers
  const refreshMcp = useSetAtom(refreshMcpAtom)
  const [draftMcp, setDraftMcp] = useAtom(draftMcpAtom)
  const mcpChoice = useMemo<McpSessionChoice>(() => {
    if (!toolsOn) return { mode: 'off' }
    if (draftSessionId && activeSession?.mcp) return activeSession.mcp
    return draftMcp[mode] ?? { mode: 'auto' }
  }, [activeSession?.mcp, draftSessionId, draftMcp, mode, toolsOn])
  const [mcpSaving, setMcpSaving] = useState(false)

  /**
   * MCP switches belong to a session, so the picker writes through immediately
   * and the runtime picks it up on the next turn; before the first send there is
   * no session yet, so the choice is remembered as a draft and handed to
   * `session.create`.
   */
  async function changeMcp(next: McpSessionChoice): Promise<void> {
    if (!toolsOn || mcpSaving) return
    if (!draftSessionId || !activeSession) {
      setDraftMcp((previous) => ({ ...previous, [mode]: next }))
      return
    }
    setMcpSaving(true)
    try {
      const updated = await window.nioma.session.setMcp(activeSession.id, next)
      setSessions((current) =>
        current.some((session) => session.id === updated.id)
          ? current.map((session) => (session.id === updated.id ? updated : session))
          : [updated, ...current],
      )
    } catch (cause) {
      updateSessionChat(activeSession.id, (state) => ({
        ...state,
        error: cause instanceof Error ? cause.message : '切换 MCP 设置失败',
      }))
    } finally {
      setMcpSaving(false)
    }
  }

  // 技能库与 MCP 一样走共享快照：技能页导入/删除后，输入框指定器无需重载即可看到。
  const skills = useAtomValue(skillsSnapshotAtom).skills
  const refreshSkills = useSetAtom(refreshSkillsAtom)
  const [draftSkillPins, setDraftSkillPins] = useAtom(draftSkillPinsAtom)
  const skillPins = useMemo<string[]>(() => {
    if (!toolsOn) return []
    if (draftSessionId && activeSession) return activeSession.skillPins ?? []
    return draftSkillPins
  }, [activeSession, draftSessionId, draftSkillPins, toolsOn])
  const [skillsSaving, setSkillsSaving] = useState(false)

  /** 技能指定属于会话：有会话就写穿（下一轮生效），首轮前暂存草稿随 create 落盘。 */
  async function changeSkillPins(next: string[]): Promise<void> {
    if (!toolsOn || skillsSaving) return
    if (!draftSessionId || !activeSession) {
      setDraftSkillPins(next)
      return
    }
    setSkillsSaving(true)
    // 乐观更新：指定态立即反映，避免受控 Checkbox 在 IPC 往返间回跳闪烁；失败回滚。
    const previous = activeSession
    setSessions((current) =>
      current.map((session) =>
        session.id === activeSession.id ? { ...session, skillPins: next } : session,
      ),
    )
    try {
      const updated = await window.nioma.session.setSkillPins(activeSession.id, next)
      setSessions((current) =>
        current.some((session) => session.id === updated.id)
          ? current.map((session) => (session.id === updated.id ? updated : session))
          : [updated, ...current],
      )
    } catch (cause) {
      setSessions((current) =>
        current.map((session) => (session.id === previous.id ? previous : session)),
      )
      updateSessionChat(activeSession.id, (state) => ({
        ...state,
        error: cause instanceof Error ? cause.message : '切换技能指定失败',
      }))
    } finally {
      setSkillsSaving(false)
    }
  }

  // 插件注册表与 MCP/技能一样走共享快照：插件中心启停/安装后，输入框指定器无需重载即可看到。
  const pluginSnapshot = useAtomValue(pluginSnapshotAtom)
  const plugins = pluginSnapshot.snapshot.plugins
  const refreshPlugins = useSetAtom(refreshPluginsAtom)
  const [draftPluginPins, setDraftPluginPins] = useAtom(draftPluginPinsAtom)
  const pluginPins = useMemo<string[]>(() => {
    if (!toolsOn) return []
    if (draftSessionId && activeSession) return activeSession.plugins ?? []
    return draftPluginPins
  }, [activeSession, draftSessionId, draftPluginPins, toolsOn])
  const [pluginsSaving, setPluginsSaving] = useState(false)

  /** 插件指定属于会话：有会话就写穿（下一轮生效），首轮前暂存草稿在建会话后补写。 */
  async function changePluginPins(next: string[]): Promise<void> {
    if (!toolsOn || pluginsSaving) return
    if (!draftSessionId || !activeSession) {
      setDraftPluginPins(next)
      return
    }
    setPluginsSaving(true)
    // 乐观更新：指定态立即反映，失败回滚。
    const previous = activeSession
    setSessions((current) =>
      current.map((session) =>
        session.id === activeSession.id ? { ...session, plugins: next } : session,
      ),
    )
    try {
      const updated = await setSessionPlugins(activeSession.id, next)
      setSessions((current) =>
        current.some((session) => session.id === updated.id)
          ? current.map((session) => (session.id === updated.id ? updated : session))
          : [updated, ...current],
      )
    } catch (cause) {
      setSessions((current) =>
        current.map((session) => (session.id === previous.id ? previous : session)),
      )
      updateSessionChat(activeSession.id, (state) => ({
        ...state,
        error: cause instanceof Error ? cause.message : '切换插件指定失败',
      }))
    } finally {
      setPluginsSaving(false)
    }
  }

  /**
   * 「存为插件」：把当前对话沉淀为可复用插件的起步提示词写进输入框草稿（不自动发送）。
   * 由内置 plugin-creator 技能提取步骤 / 提示词 / 工具依赖 / 模板 / 配置项并脱敏，
   * 生成到项目 `plugins/<slug>/` 后，用户再到插件中心「导入本地目录」。
   */
  function saveWorkflowAsPlugin(): void {
    const prompt = [
      '把这段对话里的可复用工作流保存为 Nioma 插件：',
      '',
      '请加载 `com.nioma.plugin-creator/plugin-authoring` 技能，从本次对话中提取可复用的步骤、提示词、工具依赖、模板与配置项，脱敏（不要包含密钥、账号或本机绝对路径）后在当前项目的 `plugins/<slug>/` 生成一个可分享的插件目录（plugin.json、README.md、技能与快捷指令），按技能里的清单自检，并告诉我文件清单与导入方式。',
    ].join('\n')
    const current = store.get(draftsAtom)[draftKey] ?? ''
    writeDraft(draftKey, current.trim() ? `${current.trimEnd()}\n\n${prompt}` : prompt)
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      const end = node.value.length
      node.setSelectionRange(end, end)
    })
  }

  /**
   * 点击插件快捷指令：把 `/name ` 插到草稿开头。指令调用解析要求 `/name` 位于
   * 输入起始处，已有正文则作为参数排在指令后面；随后把焦点交回输入末尾。
   */
  function insertPluginCommand(name: string): void {
    const current = store.get(draftsAtom)[draftKey] ?? ''
    const body = current.trim()
    const next = body.length === 0 ? `/${name} ` : `/${name} ${body}`
    writeDraft(draftKey, next)
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      const end = node.value.length
      node.setSelectionRange(end, end)
    })
  }

  const [reverting, setReverting] = useState<string | null>(null)
  const [revertConflict, setRevertConflict] = useState<{
    turnId: string
    path?: string
    plans: RevertFilePlan[]
  } | null>(null)
  const [executionDetails, setExecutionDetails] = useAtom(executionDetailTargetAtom)
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | null>(null)
  // 分叉中的消息 id：按钮要禁用，避免双击掉下两条一模一样的会话。
  const [forking, setForking] = useState<string | null>(null)
  const [rewinding, setRewinding] = useState<string | null>(null)
  // Reasoning body currently being fetched (message id), so the block can show
  // progress instead of an empty panel while the sidecar file is read.
  const [thinkingBusyId, setThinkingBusyId] = useState<string | null>(null)
  const copyTimer = useRef<number | null>(null)
  // The composer meter shows this conversation's context plus the cache/token
  // split of the last finished turn; the ring restores from the persisted
  // transcript, so it stays right across restarts and compactions.
  const latestUsage = useMemo(() => {
    for (let index = historyMessages.length - 1; index >= 0; index -= 1) {
      const usage = historyMessages[index]?.usage
      if (usage) return usage
    }
    return undefined
  }, [historyMessages])
  // 右上角消息导航的显示条件：开关 + 消息数阈值，都在外观设置里配置。
  const messageNavEnabled = useAtomValue(messageNavEnabledAtom)
  const messageNavMinCount = clampMessageNavMinCount(useAtomValue(messageNavMinCountAtom))
  const scrollRef = useRef<HTMLDivElement>(null)
  const followOutputRef = useRef(true)
  const pendingHistoryAnchor = useRef<{ top: number; height: number } | null>(null)
  /** 加载更早一批历史消息并保持当前阅读位置（向上插入不跳动）。 */
  function loadEarlierHistory(): void {
    if (effectiveStart <= 0) return
    const element = scrollRef.current
    if (element) {
      pendingHistoryAnchor.current = { top: element.scrollTop, height: element.scrollHeight }
    }
    setHistoryStart(Math.max(0, effectiveStart - INITIAL_HISTORY_MESSAGES))
  }
  useLayoutEffect(() => {
    const anchor = pendingHistoryAnchor.current
    if (!anchor) return
    pendingHistoryAnchor.current = null
    const element = scrollRef.current
    if (!element) return
    element.scrollTop = Math.max(0, element.scrollHeight - anchor.height + anchor.top)
  }, [historyStart])
  useEffect(() => {
    setHistoryStart(null)
  }, [activeSessionId])
  /** 已经按记忆定位过的会话：历史是异步到的，定位只能在 loaded 之后做一次。 */
  const restoredSessionRef = useRef<string | null>(null)
  const [showJump, setShowJump] = useState(false)

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      // 关掉对话区（切视图、退出）时把最后一段滚动位置落盘。
      flushScroll()
    },
    [],
  )

  useEffect(() => {
    let cancelled = false
    void window.nioma.channels
      .list()
      .then((list) => {
        if (!cancelled) setChannels(list)
      })
      .catch(() => {
        if (!cancelled) setChannels([])
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId])

  async function exportSession(format: 'markdown' | 'json'): Promise<void> {
    if (!activeSessionId || exporting) return
    setExporting(true)
    try {
      const result = await window.nioma.session.export(activeSessionId, format)
      if (result.saved && result.path) {
        notify.success({ title: '已导出对话', description: result.path })
      }
    } catch (cause) {
      notify.error({ title: '导出失败', description: formatIpcError(cause) })
    } finally {
      setExporting(false)
    }
  }

  // 检索结果跳转：滚到目标轮次并短暂高亮。只消费一次，读不到就放弃并清空，
  // 避免切回会话时又莫名跳一次。
  useEffect(() => {
    if (!focusTurn) return
    // 跨项目/跨会话跳转时历史还没读完：等当前会话 loaded 再定位，不能立刻放弃。
    if (!activeSessionId || !chat?.loaded) return
    const target = focusTurn
    const timer = window.setTimeout(() => {
      const element = document.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(target)}"]`)
      if (element) {
        element.scrollIntoView({ block: 'center', behavior: 'smooth' })
        element.classList.add('turn-focus')
        window.setTimeout(() => element.classList.remove('turn-focus'), 1600)
        setFocusTurn(null)
        return
      }
      const index = historyMessages.findIndex((message) => message.turnId === target)
      if (index >= 0 && index < effectiveStart) {
        setHistoryStart(Math.max(0, index - 4))
      } else if (index >= 0) {
        // 目标已挂载但当前 DOM 未命中，下一轮 effect 再尝试一次。
        setHistoryStart((current) => (current === null ? effectiveStart : current))
      }
    }, 80)
    return () => window.clearTimeout(timer)
  }, [focusTurn, activeSessionId, chat?.loaded, setFocusTurn, messages.length, historyStart, effectiveStart, historyMessages])

  // 执行记录定位：滚到对应助手消息并短暂高亮。与检索跳转分开，检索落到整轮起点，
  // 执行记录对应的是助手那一轮回复；同样只消费一次，读不到就放弃并清空。
  const [executionAnchor, setExecutionAnchor] = useAtom(executionAnchorAtom)
  useEffect(() => {
    if (!executionAnchor) return
    if (!activeSessionId || !chat?.loaded) return
    const target = executionAnchor
    const timer = window.setTimeout(() => {
      const root = scrollRef.current ?? document
      const element =
        root.querySelector<HTMLElement>(`.message.assistant[data-turn-id="${CSS.escape(target)}"]`) ??
        root.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(target)}"]`)
      if (element) {
        element.scrollIntoView({ block: 'center', behavior: 'smooth' })
        element.classList.remove('turn-focus')
        void element.offsetWidth
        element.classList.add('turn-focus')
        window.setTimeout(() => element.classList.remove('turn-focus'), 1600)
        setExecutionAnchor(null)
        return
      }
      const index = historyMessages.findIndex((message) => message.turnId === target)
      if (index >= 0 && index < effectiveStart) {
        setHistoryStart(Math.max(0, index - 4))
      }
    }, 80)
    return () => window.clearTimeout(timer)
  }, [executionAnchor, activeSessionId, chat?.loaded, messages.length, setExecutionAnchor, historyStart, effectiveStart, historyMessages])

  // Load the MCP snapshot once; later changes arrive through the shared atom.
  useEffect(() => {
    void refreshMcp().catch(() => undefined)
  }, [refreshMcp])

  // 技能库快照同理：挂载时读一次，变更经共享 atom 到达。
  useEffect(() => {
    void refreshSkills().catch(() => undefined)
  }, [refreshSkills])

  // 插件注册表同理：插件中心启停/安装/配置后，输入框指定器看到的是同一份快照。
  useEffect(() => {
    void refreshPlugins().catch(() => undefined)
  }, [refreshPlugins])

  // History backfill: only for sessions whose cache is not yet the full
  // picture (first open after launch). applyHistory merges persisted turns
  // with whatever live state already accumulated; it never wipes live turns.
  // 刷新恢复：先请求主进程把进行中轮次的快照推进轮询队列，再读历史。
  // 日志对运行中的轮次只有 turn/start，历史接口会跳过它；快照事件经同一条
  // 有序队列到达，重建 live 轮次后后续增量自然衔接。两种到达顺序都成立：
  // 快照先到则 applyHistory 把它当 live-only 轮次保留；历史先到则快照随后重建。
  useEffect(() => {
    if (!activeSessionId) return
    if (getSessionChat(activeSessionId)?.loaded) return
    const sessionId = activeSessionId
    void (async () => {
      try {
        await window.nioma.agent.recover(sessionId)
      } catch {
        // 恢复失败不阻断历史回填；最坏情况退回旧行为（等 run 结束后补全）。
      }
      try {
        const turns = await window.nioma.session.history(sessionId)
        updateSessionChat(sessionId, (state) => applyHistory(state, turns))
      } catch (cause) {
        // A log from a newer version (or an unreadable one) must not look like an
        // empty conversation: say why the pane has no history, then unlock it.
        updateSessionChat(sessionId, markLoaded)
        notify.error({
          title: '会话记录读取失败',
          description: formatIpcError(cause, '无法读取这段对话的历史'),
        })
      }
    })()
  }, [activeSessionId])

  function scrollToLatest(): void {
    followOutputRef.current = true
    setShowJump(false)
    const element = scrollRef.current
    if (!element) return
    element.scrollTop = element.scrollHeight
    // 贴底不需要记位置：下次打开就该在底部。
    if (activeSessionId) rememberScrollPosition(activeSessionId, null)
  }

  /**
   * 跳到某条消息：右上角消息导航点进来时用。
   *
   * 与检索结果的 turn-focus 共用同一套反馈：居中滚过去 + 短暂高亮。先摘类再
   * 强制回流，连续点同一条时动画才会重新播一遍，否则第二次点击毫无反应。
   */
  function jumpToMessage(id: string): void {
    const perform = (): void => {
      const root = scrollRef.current
      if (!root) return
      const element = root.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)
      if (!element) return
      element.scrollIntoView({ block: 'center', behavior: 'smooth' })
      element.classList.remove('turn-focus')
      void element.offsetWidth
      element.classList.add('turn-focus')
      window.setTimeout(() => element.classList.remove('turn-focus'), 1600)
    }
    const root = scrollRef.current
    if (root?.querySelector(`[data-message-id="${CSS.escape(id)}"]`)) {
      perform()
      return
    }
    // 目标在尚未挂载的更早历史里：展开到能覆盖目标的窗口后再滚动定位。
    const index = historyMessages.findIndex((message) => message.id === id)
    if (index < 0) return
    setHistoryStart(Math.max(0, index))
    window.setTimeout(perform, 80)
  }

  function handleScroll(): void {
    const element = scrollRef.current
    if (!element) return
    const nearBottom = isNearBottom(element.scrollTop, element.scrollHeight, element.clientHeight)
    if (followOutputRef.current !== nearBottom) {
      followOutputRef.current = nearBottom
      setShowJump(!nearBottom)
      // 用户翻到历史区域时冻结当前窗口，后续新消息只追加不挤掉顶部已读内容。
      if (!nearBottom && historyStart === null) {
        setHistoryStart(effectiveStart)
      }
    }
    if (!nearBottom && element.scrollTop <= 48 && effectiveStart > 0) {
      loadEarlierHistory()
    }
    // 贴着底部时不记位置（下次启动自然回到底部）；只有用户往回翻了才记。
    if (activeSessionId) {
      rememberScrollPosition(activeSessionId, nearBottom ? null : element.scrollTop)
    }
  }

  /**
   * 切会话：离开前把上一个会话的阅读位置刷盘，再按记下的位置恢复。
   *
   * 没记过（新会话、或从未滚动过）就贴到底，与之前的行为一致。
   */
  useEffect(() => {
    const sessionId = activeSessionId
    const remembered = sessionId ? scrollPositionFor(sessionId) : undefined
    // 历史是异步到的，真正的定位在 loaded 之后那一步；这里先把跟随状态摆对，
    // 避免历史回填时又贴到底。
    restoredSessionRef.current = null
    followOutputRef.current = remembered === undefined
    setShowJump(false)
    const frame = requestAnimationFrame(() => {
      const element = scrollRef.current
      if (!element) return
      if (remembered === undefined) {
        element.scrollTop = element.scrollHeight
        return
      }
      element.scrollTop = clampScrollTop(remembered, element.scrollHeight, element.clientHeight)
      const nearBottom = isNearBottom(element.scrollTop, element.scrollHeight, element.clientHeight)
      followOutputRef.current = nearBottom
      setShowJump(!nearBottom)
    })
    return () => {
      cancelAnimationFrame(frame)
      // 跳走前把待写的位置落盘：靠防抖的话这次切换就丢了。
      flushScroll()
    }
  }, [activeSessionId])

  /**
   * 历史到齐后按记忆定位。
   *
   * 切会话那一刻消息列表还是空的（历史在异步读），scrollHeight 撑不起来，
   * 位置会被夹成 0；所以等 `loaded` 之后再来一次，并且等两帧让消息完成布局。
   */
  useEffect(() => {
    const sessionId = activeSessionId
    if (!sessionId || !chat?.loaded) return
    if (restoredSessionRef.current === sessionId) return
    const remembered = scrollPositionFor(sessionId)
    // 记住的位置可能落在早期历史里：先展开完整历史再按像素恢复，避免被夹到顶部。
    if (remembered !== undefined && effectiveStart > 0) {
      setHistoryStart(0)
      return
    }
    restoredSessionRef.current = sessionId
    if (remembered === undefined) return

    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        const element = scrollRef.current
        if (!element) return
        element.scrollTop = clampScrollTop(remembered, element.scrollHeight, element.clientHeight)
        const nearBottom = isNearBottom(element.scrollTop, element.scrollHeight, element.clientHeight)
        followOutputRef.current = nearBottom
        setShowJump(!nearBottom)
      })
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [activeSessionId, chat?.loaded, effectiveStart, historyStart])

  useEffect(() => {
    const element = scrollRef.current
    // Streaming is allowed to follow only while the reader is already near
    // the bottom. Scrolling up pins the reading position until explicitly
    // returning to the latest output.
    if (element && followOutputRef.current) element.scrollTop = element.scrollHeight
  }, [messages, toolSteps])

  async function copyMessage(message: ChatMessage): Promise<void> {
    let ok = true
    try {
      await window.nioma.clipboard.write(message.text)
    } catch {
      ok = false
    }
    setCopied({ id: message.id, ok })
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(null), 1500)
  }

  /** 把整条消息作为引用放进输入框，效果等同划词选中全文后点「引用到输入框」。 */
  function quoteMessage(message: ChatMessage): void {
    if (!message.text.trim()) return
    const turnNumber = message.turnId ? turnNumbers.get(message.turnId) : undefined
    handleQuoteSelection({
      text: message.text,
      role: message.role,
      ...(message.turnId ? { turnId: message.turnId } : {}),
      ...(turnNumber ? { turnNumber } : {}),
      code: false,
    })
  }

  /**
   * 从这一轮分叉：源会话原样保留，新会话带走这一轮（含）之前的对话。
   *
   * 分叉出来的是一个独立会话，所以顺手把被分叉的那句用户输入预填进新会话的
   * 输入框：用户改一句话就能换方向继续，这正是 Pi `/fork` 的语义。文件改动
   * 不跟着走——两条分支共享同一个项目目录。
   */
  /**
   * 气泡底部的操作条。
   *
   * 复制与引用两条消息都有；分叉与重做只挂在 assistant 气泡上——它们处置的是
   * 「这一轮的结果」，放在回复下方才不会读成「从这轮之前开始」。淡色常显、hover
   * 加深，与侧栏的行内动作保持一致。
   */

  /**
   * 这一轮的用户输入。
   *
   * 操作按钮挂在 assistant 气泡下方（处置的是这一轮的结果），所以回填输入框时
   * 不能直接用 `message.text`——那是回复正文。按 turnId 找回提问。
   */
  function promptOfTurn(turnId: string): string {
    return messages.find((item) => item.role === 'user' && item.turnId === turnId)?.text ?? ''
  }

  /** 这一轮及之后还剩几轮（用于回退确认文案）。 */
  function turnsFrom(turnId: string): number {
    const start = messages.findIndex((item) => item.role === 'user' && item.turnId === turnId)
    if (start < 0) return 1
    return messages.slice(start).filter((item) => item.role === 'user').length
  }

  async function forkFrom(message: ChatMessage): Promise<void> {
    if (!activeSessionId || forking || status === 'streaming') return
    const turnId = message.turnId
    if (!turnId) return

    setForking(message.id)
    try {
      const created = await window.nioma.session.fork({
        sessionId: activeSessionId,
        fromTurnId: turnId,
      })
      setSessions(await window.nioma.session.list())
      writeDraft(composerDraftKey(created.id, scopeInTab(created, mode), created.projectId), promptOfTurn(turnId))
      setActiveSessionId(created.id)
      pushMessage({ tone: 'success', text: `已分叉为「${created.title}」` })
    } catch (cause) {
      pushMessage({ tone: 'error', text: formatIpcError(cause, '分叉失败') })
    } finally {
      setForking(null)
    }
  }

  /**
   * 回退到这一轮之前：同一会话内把分支点移回去，这轮及之后的轮次进入隐藏分支
   * （记录仍在磁盘上），输入框预填这轮的原文，改完重发就开出新分支。
   *
   * 回退的是对话，不是工作区：已经发生的文件改动不会自动撤销，确认框里写清楚。
   */
  async function rewindFrom(message: ChatMessage): Promise<void> {
    if (!activeSessionId || rewinding || status === 'streaming') return
    const turnId = message.turnId
    if (!turnId) return

    const dropped = turnsFrom(turnId)
    const ok = await confirm({
      title: '重做这一轮？',
      content:
        `这轮及之后的 ${dropped} 轮对话会从当前分支移出（记录仍保留在磁盘上），` +
        '这轮的提问会放回输入框，改完重发就从这里开出新分支。' +
        '已经发生的文件改动不会自动撤销，需要的话在改动列表里逐个撤销。',
      okText: '重做这一轮',
    })
    if (!ok) return

    setRewinding(message.id)
    try {
      const result = await window.nioma.session.rewind({ sessionId: activeSessionId, turnId })
      updateSessionChat(activeSessionId, (state) => replaceWithHistory(state, result.turns))
      writeDraft(draftKey, promptOfTurn(turnId))
      pushMessage({
        tone: 'success',
        text:
          result.dropped > 0
            ? `已回退 ${result.dropped} 轮，改完重发就会开出新分支`
            : '已经在分支点上了',
      })
    } catch (cause) {
      pushMessage({ tone: 'error', text: formatIpcError(cause, '回退失败') })
    } finally {
      setRewinding(null)
    }
  }

  /**
   * Fetch a restored turn's reasoning. History ships only the character count;
   * the body lives in a sidecar file and is read when the block is expanded.
   */
  async function loadThinking(message: ChatMessage): Promise<void> {
    const sessionId = activeSessionId
    const turnId = message.turnId
    if (!sessionId || !turnId || thinkingBusyId) return

    setThinkingBusyId(message.id)
    try {
      const result = await window.nioma.session.thinking(sessionId, turnId)
      updateSessionChat(sessionId, (state) => ({
        ...state,
        messages: state.messages.map((item) =>
          item.id === message.id ? { ...item, thinking: result?.text ?? '' } : item,
        ),
      }))
    } catch (cause) {
      pushMessage({
        tone: 'error',
        text: formatIpcError(cause, '读取思考内容失败'),
        ...(message.turnId ? { detail: `轮次 ${message.turnId}` } : {}),
      })
    } finally {
      setThinkingBusyId(null)
    }
  }

  async function changeChannel(channelId: string, modelId: string): Promise<void> {
    if (channelSaving) return
    // 与主进程（session:setChannel / 远控 sessions/setModel）同一套限制：运行中、
    // 待审批或有排队消息时不能切换模型。
    if (modelLockedReason) {
      notify.error({ title: `暂不能切换模型：${modelLockedReason}` })
      return
    }
    if (!activeSessionId) {
      // No session yet: remember the choice and let the first send create the
      // session with it, instead of forcing a throwaway session to switch.
      setDraftChannels((previous) => ({ ...previous, [mode]: { channelId, modelId } }))
      return
    }
    if (channelId === selectedChannel?.id && modelId === selectedModelId) return
    setChannelSaving(true)
    try {
      const updated = await window.nioma.session.setChannel(activeSessionId, channelId, modelId)
      setSessions((current) =>
        current.some((session) => session.id === updated.id)
          ? current.map((session) => (session.id === updated.id ? updated : session))
          : [updated, ...current],
      )
    } catch (cause) {
      updateSessionChat(activeSessionId, (state) => ({
        ...state,
        error: cause instanceof Error ? cause.message : '切换模型渠道失败',
      }))
    } finally {
      setChannelSaving(false)
    }
  }

  async function ensureSession(): Promise<string | null> {
    // Reuse the active conversation only when it belongs to the current mode: a
    // mode flip leaves the previous mode's session selected for a frame, and a
    // `new:<mode>` draft must never be sent into the wrong pane.
    if (activeSessionId && (!activeSession || tabOfSession(activeSession) === mode)) return activeSessionId
    // 首轮前指定的插件草稿由 createSessionAtom 随 session.create 一并落盘并清空，
    // 这里不再重复补写（与技能指定、MCP 选择同一路径）。
    const created = await createSession()
    if (!created) return null
    return created.id
  }

  async function pickAttachments(): Promise<void> {
    if (attachmentBusy || compacting) return
    setAttachmentBusy(true)
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      notifyAttachmentsChanged(sessionId, await window.nioma.attachments.pick(sessionId))
    } catch (cause) {
      notify.error({ title: cause instanceof Error ? cause.message : '添加附件失败', durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  const [verification, setVerification] = useAtom(verificationAtom)
  const checks = project ? verification[project.id] ?? [] : []
  /** 通用会话的工具开关（缺省 = auto）；其他会话恒为 auto。 */
  const toolsMode: SessionToolMode = generalSession ? toolsModeOf(activeSession) : 'auto'
  /** 运行中/等待审批：工具开关禁用，并在悬停提示里说明原因。 */
  // 有排队轮次时也不能切换：排队的消息已按旧快照入队，切了会让界面与实际不一致。
  const turnQueues = useAtomValue(turnQueuesAtom)
  const queuedTurns = draftSessionId ? (turnQueues[draftSessionId]?.items.length ?? 0) : 0
  const toolsLocked =
    activeSession?.status === 'running' ||
    status === 'streaming' ||
    status === 'running' ||
    queuedTurns > 0 ||
    Boolean(consulting)
  /** 待审批（审批 / 提问 / 方案）属于当前会话：与运行中、排队中一样禁止切换模型。 */
  const pendingInteractions = useAtomValue(pendingInteractionsAtom)
  const pendingForSession = activeSessionId
    ? pendingInteractions.some((request) => interactionSessionId(request) === activeSessionId)
    : false
  const modelLockedReason =
    activeSession?.status === 'running' || status === 'streaming' || status === 'running'
      ? '回复进行中，结束或停止后再切换模型'
      : pendingForSession
        ? '等待交互处理，处理完后再切换模型'
        : queuedTurns > 0
          ? '有排队轮次，处理完排队后再切换模型'
          : null

  /**
   * 发送文本。`onlyDrafts` 用于单独发送某一条草稿：只带指定元素与批注，
   * 发送成功后也只从草稿列表里移除这几条，其余保留继续编辑。
   */
  /**
   * 任务库「新会话执行」：锁定任务版本、去重启动，在所属项目新建会话（失败重试优先复用
   * 已有的空会话），准备内容后走同一条发送链路。模型正常结束不自动勾选业务完成。
   */
  async function executeLibraryTask(request: LibraryRunRequest): Promise<void> {
    const requestId = `task-${request.seq}-${Date.now()}`
    try {
      const taskEntry = await window.nioma.library
        .get({ kind: 'task', scope: 'project', projectId: request.projectId, id: request.taskId })
        .catch(() => null)
      const run = await window.nioma.library.startRun({
        projectId: request.projectId,
        taskId: request.taskId,
        requestId,
      })
      if (run.status !== 'starting') {
        if (run.sessionId) {
          setMode('agent')
          setActiveSessionId(run.sessionId)
        }
        notify.info({ title: '这条任务已经在启动或运行中' })
        return
      }

      let sessionId: string | null = null
      const previousSessionId = taskEntry?.run?.sessionId
      // 上一次执行失败但留下了会话：复用这个空会话，不重复堆空白会话。
      if (
        previousSessionId &&
        taskEntry?.run?.status === 'failed' &&
        sessions.some((session) => session.id === previousSessionId)
      ) {
        sessionId = previousSessionId
        setMode('agent')
        setActiveSessionId(previousSessionId)
      } else {
        const session = await window.nioma.session.create({
          mode: 'agent',
          scope: 'project',
          projectId: request.projectId,
        })
        sessionId = session.id
        setSessions(await window.nioma.session.list())
        setMode('agent')
        setActiveSessionId(session.id)
        updateSessionChat(session.id, markLoaded)
      }
      const targetSessionId = sessionId

      const prepared = await window.nioma.library.materialize({
        id: request.taskId,
        kind: 'task',
        scope: 'project',
        projectId: request.projectId,
        sessionId: targetSessionId,
        targetMode: 'agent',
        targetProjectId: request.projectId,
      })
      if (prepared.issues.length > 0) {
        const summary = prepared.issues.map((issue) => issue.message).join('；')
        await window.nioma.library
          .finishRun({
            projectId: request.projectId,
            taskId: request.taskId,
            runId: run.id,
            status: 'failed',
            sessionId: targetSessionId,
            error: `引用失效：${summary}`,
          })
          .catch(() => undefined)
        notify.warn({ title: '任务未执行：引用已失效', description: summary, durationMs: 8000 })
        return
      }

      const attachments = prepared.refs.flatMap((ref) =>
        ref.kind === 'attachment' && ref.attachment ? [ref.attachment] : [],
      )
      const attachmentIds = attachments.map((attachment) => attachment.id)
      const pendingId = `pending-${++pendingTurnSeq}`
      updateSessionChat(targetSessionId, (state) =>
        appendUserTurn(state, prepared.text, pendingId, attachments),
      )
      const result = await window.nioma.agent.send(
        prepared.text,
        targetSessionId,
        [],
        attachmentIds,
      )
      if ('cancelled' in result) {
        updateSessionChat(targetSessionId, (state) => cancelPendingTurn(state, pendingId))
        await window.nioma.library
          .finishRun({
            projectId: request.projectId,
            taskId: request.taskId,
            runId: run.id,
            status: 'cancelled',
            sessionId: targetSessionId,
          })
          .catch(() => undefined)
        return
      }
      updateSessionChat(targetSessionId, (state) =>
        adoptPendingTurn(state, pendingId, result.runId),
      )
      trackLibraryRun({
        projectId: request.projectId,
        taskId: request.taskId,
        runId: run.id,
        sessionId: targetSessionId,
        turnId: result.runId,
      })
      await window.nioma.library
        .finishRun({
          projectId: request.projectId,
          taskId: request.taskId,
          runId: run.id,
          status: 'running',
          sessionId: targetSessionId,
          turnId: result.runId,
        })
        .catch(() => undefined)
    } catch (cause) {
      const message = formatIpcError(cause)
      notify.error({ title: '任务启动失败', description: message, durationMs: 8000 })
    }
  }

  useEffect(() => {
    if (!libraryRunRequest) return
    const request = libraryRunRequest
    setLibraryRunRequest(null)
    void executeLibraryTask(request)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libraryRunRequest])

  async function sendText(
    text: string,
    options: {
      referencedPaths?: string[]
      attachments?: AttachmentInfo[]
      onlyDrafts?: PickedElementDraft[]
      originDraftKey?: string
      quotesOverride?: SelectionQuote[]
      selected?: InlineFile[]
    } = {},
  ): Promise<boolean | void> {
    const {
      referencedPaths = [], attachments = [], onlyDrafts, originDraftKey, quotesOverride, selected = [],
    } = options
    const drafts = onlyDrafts ?? pickedDrafts
    const quotesForTurn: SelectionQuote[] = quotesOverride ?? quoteDraftsPayload(quoteDrafts)
    if ((!text && drafts.length === 0 && quotesForTurn.length === 0) || status === 'streaming' || compacting || sendingRef.current || attachmentBusy) return

    const sessionId = await ensureSession()
    // 首次建会话失败：草稿还在原桶里（没有提前清空），直接返回。
    if (!sessionId) return

    const targetDraftKey = composerDraftKey(sessionId, scope, activeProjectId)
    // 会话已建好，草稿已随 createSessionAtom 迁到会话桶；从这里开始把它当作待恢复对象。
    if (originDraftKey) writeDraft(targetDraftKey, '')

    sendingRef.current = true
    followOutputRef.current = true
    setShowJump(false)
    // 临时轮次号：乐观回显先落地，真实 runId 回来再换（见 adoptPendingTurn）。
    // 与 `catch` 共用一个名字，所以声明放在 try 之前。
    const pendingId = `pending-${++pendingTurnSeq}`
    try {
      // 用户气泡先落地，不等发送结果：主进程要先跑完顾问咨询才起跑，等它回来
      // 意味着十几秒的空白界面。真实 runId 回来后再用 adoptPendingTurn 把临时
      // 轮次号换掉，后续事件（delta/finished）就能按 runId 精确挂上。
      // 没有点选元素时不传第 5 个参数：调用形状保持原样。
      // 只选了元素没打字时，给模型一句最小说明；气泡里显示的是元素 chip，
      // 不需要用户看到这句自动补的话。
      const messageText = originDraftKey ? expandFiles(text, selected) : text
      const outgoing =
        messageText ||
        (drafts.length > 1
          ? `看看这 ${drafts.length} 处元素（页面上已按 1、2、3 标注）。`
          : drafts.length === 1
            ? '看看这个元素。'
            : '请围绕我引用的内容展开说明。')
      const elementRefs = drafts.map((draft) => ({
        selector: draft.element.selector,
        label: draft.element.componentChain[0] ?? draft.element.tag,
        source: draft.element.source
          ? { path: draft.element.source.path, line: draft.element.source.line }
          : null,
        text: draft.element.text,
        note: draft.note.trim(),
      }))
      // `#专家` 只对这条消息生效：解析到就带上，让主进程先咨询再实施。
      // 没有引用时保持原来的 4/5 参数形状，现有调用方与断言不受影响。
      const advisor = resolveExpertMention(outgoing, expertOptions)
      const elementPayload =
        drafts.length > 0
          ? drafts.map((draft) => ({ element: draft.element, note: draft.note.trim() }))
          : undefined
      // 顾问咨询跑在主 run 之前，发送要等它结束（可能十几秒）。气泡不能等到那时候
      // 才出现，否则用户看到的是「发了没反应」。所以先用临时轮次号落地。
      const consultantName =
        advisor?.name ??
        (sessionExpertId
          ? (expertOptions.find((expert) => expert.id === sessionExpertId)?.name ?? null)
          : null)
      updateSessionChat(sessionId, (state) =>
        markConsulting(
          appendUserTurn(
            state,
            messageText,
            pendingId,
            attachments,
            elementRefs,
            selectedModelId || undefined,
            quotesForTurn.length > 0 ? quotesForTurn : undefined,
          ),
          consultantName,
        ),
      )
      const attachmentIds = attachments.map((attachment) => attachment.id)
      const result =
        checks.length > 0
          ? await window.nioma.agent.send(outgoing, sessionId, referencedPaths, attachmentIds, elementPayload, advisor?.id, quotesForTurn, checks)
          : quotesForTurn.length > 0
          ? await window.nioma.agent.send(
              outgoing,
              sessionId,
              referencedPaths,
              attachmentIds,
              elementPayload,
              advisor?.id,
              quotesForTurn,
            )
          : advisor
            ? await window.nioma.agent.send(
                outgoing,
                sessionId,
                referencedPaths,
                attachmentIds,
                elementPayload,
                advisor.id,
              )
            : elementPayload
              ? await window.nioma.agent.send(
                  outgoing,
                  sessionId,
                  referencedPaths,
                  attachmentIds,
                  elementPayload,
                )
              : await window.nioma.agent.send(
                  outgoing,
                  sessionId,
                  referencedPaths,
                  attachmentIds,
                )
      if ('cancelled' in result) {
        // 用户在咨询阶段按了停止：这一轮没起跑，撤掉回显，把话放回输入框。
        updateSessionChat(sessionId, (state) => cancelPendingTurn(state, pendingId))
        // 落回这个会话自己的草稿桶（不是发送前那个 `new:<mode>`）：发送已经把两条
        // 会话并成一条了，放回旧桶用户就看不见。
        if (originDraftKey !== undefined || !onlyDrafts) {
          mergeDraft({ key: targetDraftKey, value: text })
        }
        return
      }
      const runId = result.runId
      if (drafts.length > 0) {
        if (onlyDrafts) {
          // 单独发送：只移除发出去的那几条，其余保留继续改。
          const sent = new Set(onlyDrafts.map((draft) => draft.id))
          // 会话派生原子只接受整列表替换，过滤后回写。
          setPickedDrafts(pickedDrafts.filter((draft) => !sent.has(draft.id)))
        } else {
          setPickedDrafts([])
        }
      }
      if (quotesForTurn.length > 0 && !quotesOverride) clearQuotesForSession(sessionId)
      updateSessionChat(sessionId, (state) =>
        // 发送时选中的模型先挂在乐观回显上；run.started 会用 runtime 回报的
        // 权威 modelId 覆盖它。
        adoptPendingTurn(state, pendingId, runId, selectedModelId || undefined),
      )
      if (attachments.length) notifyAttachmentsChanged(sessionId)
      return true
    } catch (cause) {
      updateSessionChat(sessionId, (state) =>
        setSendError(
          state,
          pendingId,
          cause instanceof Error ? cause.message : '发送失败',
        ),
      )
      // 发送被拒：把正文放回草稿（保留等待期间用户新写的内容）。
      if (originDraftKey !== undefined) {
        mergeDraft({ key: targetDraftKey, value: text })
      }
    } finally {
      sendingRef.current = false
    }
  }

  /** Resend the user input that produced a failed/stopped assistant turn. */
  async function retry(assistantMessageId: string): Promise<void> {
    if (status === 'streaming') return
    const index = messages.findIndex((message) => message.id === assistantMessageId)
    if (index < 1) return
    const userMessage = messages[index - 1]
    if (
      userMessage?.role !== 'user' ||
      (!userMessage.text && (userMessage.quotes?.length ?? 0) === 0)
    ) {
      return
    }
    // Re-resolve @mentions against the current tree so a renamed file
    // surfaces as a broken chip instead of silently vanishing.
    const { resolved } = resolveMentions(userMessage.text, byPath)
    await sendText(userMessage.text, {
      referencedPaths: resolved.map((entry) => entry.token),
      attachments: userMessage.attachments,
      quotesOverride: userMessage.quotes,
    })
  }

  async function stop(): Promise<void> {
    if (status !== 'streaming') return
    try {
      // 带上会话 id：多 run 之后“最后一个 run”不再等于“我看的这个会话”，
      // 停止必须精确到当前会话（并连带它的子会话）。
      await window.nioma.agent.stop(activeSessionId ?? undefined)
    } catch {
      // Runtime may already be idle.
    }
  }

  async function revert(
    turnId: string,
    path: string,
    strategy?: 'overwrite' | 'merge',
  ): Promise<void> {
    if (reverting || !activeSessionId) return
    const revertKey = `${turnId}:${path}`
    setReverting(revertKey)
    try {
      if (!strategy) {
        const preview = await window.nioma.session.revertPreview(activeSessionId, turnId, path)
        const plan = preview.files[0]
        if (plan && plan.status !== 'clean') {
          setRevertConflict({ turnId, path, plans: [plan] })
          return
        }
      }
      const result = await window.nioma.session.revert(
        activeSessionId,
        turnId,
        path,
        strategy ? { strategy } : {},
      )
      if (result.status !== 'reverted') {
        if (result.conflict) setRevertConflict({ turnId, path, plans: [result.conflict] })
        return
      }
      setRevertConflict(null)
      updateSessionChat(activeSessionId, (state) => updateTurnChanges(state, turnId, result.changes))
      // Reverting a generated file deletes it on disk. The side panel keeps its
      // own cached tree, so tell it the session files changed.
      notifyAttachmentsChanged(activeSessionId)
    } catch (cause) {
      updateSessionChat(activeSessionId, (state) => ({
        ...state,
        error: formatIpcError(cause, '撤销失败'),
      }))
    } finally {
      setReverting(null)
    }
  }

  async function revertTurn(turnId: string, strategy?: 'overwrite' | 'merge'): Promise<void> {
    if (reverting || !activeSessionId) return
    setReverting(`turn:${turnId}`)
    try {
      const result = await window.nioma.session.revertTurn(
        activeSessionId,
        turnId,
        strategy ? { strategy } : {},
      )
      if (result.status !== 'reverted' && result.status !== 'nothing') {
        setRevertConflict({
          turnId,
          plans: result.files.filter((plan) => plan.status !== 'clean'),
        })
        return
      }
      setRevertConflict(null)
      updateSessionChat(activeSessionId, (state) => updateTurnChanges(state, turnId, result.changes))
      notifyAttachmentsChanged(activeSessionId)
    } catch (cause) {
      updateSessionChat(activeSessionId, (state) => ({
        ...state,
        error: formatIpcError(cause, '撤销失败'),
      }))
    } finally {
      setReverting(null)
    }
  }

  // 历史消息只随展示数据更新。点击时取最新提交的处理函数，避免重试等操作
  // 捕获旧的模型选择、草稿或会话状态。
  const actions: ChatActions = {
    copyMessage, quoteMessage, saveMessageAsTemplate, forkFrom, rewindFrom, loadThinking,
    openGeneratedFile, openMessageFile, revert, revertTurn, openChangedFile, retry,
  }
  const historyActions = useRef<ChatActions>(actions)
  useLayoutEffect(() => { historyActions.current = actions }, [actions])

  // 历史状态串缓存前缀，流式增量只追加最后一条，避免每次增量遍历全部消息。
  const historyState = useMemo(() => historyMessages
    .map((message) => `${message.role}:${message.text.length}:${message.status ?? 'none'}`)
    .join(','), [historyMessages])
  const messageState = streamingLast
    ? `${historyState ? `${historyState},` : ''}${streamingLast.role}:${streamingLast.text.length}:${streamingLast.status ?? 'none'}`
    : historyState
  // 首次排版后才允许跳过屏外内容，保证按像素恢复阅读位置时有真实行高。
  // 共用一个观察器，流式更新时不重新测量已完成的历史消息。
  const measureHistoryRow = useMemo(() => {
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        if (!(target instanceof HTMLElement) || contentRect.height <= 0) continue
        observer.unobserve(target)
        target.style.setProperty('--message-height', `${contentRect.height}px`)
        target.classList.add('measured-history')
      }
    })
    return (row: HTMLElement | null) => {
      if (!row) return
      observer.observe(row)
      return () => {
        observer.unobserve(row)
        row.classList.remove('measured-history')
        row.style.removeProperty('--message-height')
      }
    }
  }, [])
  /**
   * 历史用户消息「另存为提示词」：保存前列出无法恢复的上下文（划词引用、元素引用、
   * 文件引用），附件复制成库内独立副本，正文里的 `@"path"` 还原为项目/外部引用标记。
   */
  async function saveMessageAsTemplate(message: ChatMessage): Promise<void> {
    const attachments = message.attachments ?? []
    const unrecoverable: string[] = []
    if (message.quotes?.length) unrecoverable.push('划词引用')
    if (message.pickedElements?.length) unrecoverable.push('页面元素引用')
    const isProject = scope === 'project' && Boolean(activeProjectId)
    const ok = await confirm({
      title: '将这条消息另存为提示词',
      content:
        unrecoverable.length > 0
          ? `以下上下文无法从历史消息恢复，不会保存：${unrecoverable.join('、')}。其余正文与附件会保存为${isProject ? '当前项目的' : '全局'}提示词。`
          : `正文与附件会保存为${isProject ? '当前项目的' : '全局'}提示词模板，之后可以继续编辑。`,
      okText: '保存为提示词',
    })
    if (!ok) return
    try {
      let body = message.text
      const inputs: Array<{ token: string; sessionId: string; attachmentId: string }> = []
      const attachmentsForCopy = attachments.filter((item) => item.kind === 'image' || item.kind === 'file')
      if (attachmentsForCopy.length > 0 && activeSessionId) {
        const tokens: string[] = []
        for (const item of attachmentsForCopy) {
          // 同名附件在正文里用现有别名规则区分
          let token = `@「${item.name.replace(/[「」\r\n]/g, '_')}」`
          for (let n = 2; body.includes(token) || tokens.includes(token); n++) {
            token = `@「${item.name.replace(/[「」\r\n]/g, '_')} · ${n}」`
          }
          tokens.push(token)
          inputs.push({ token, sessionId: activeSessionId, attachmentId: item.id })
        }
        body = body.trimEnd() + '\n\n' + tokens.join(' ')
      }
      // 历史消息里项目/生成文件引用是展开后的 `@"path"` 形态：还原成正文标记。
      const refs: Array<
        | { source: 'project'; token: string; path: string; dir: boolean }
        | { source: 'external'; token: string; path: string; dir: boolean }
        | { source: 'generated'; token: string; path: string; sessionId: string }
      > = []
      body = body.replace(/@"([^"\n]+)"/g, (raw, rawPath: string) => {
        const fullPath = rawPath
        if (fullPath.startsWith('gen:')) {
          // 历史会话的生成目录不在当前会话：作为纯文本保留，不静默授权。
          unrecoverable.push(`生成文件 ${fullPath}`)
          return raw
        }
        const token = fullPath.startsWith('/') ? raw : raw
        const isExternal = fullPath.startsWith('/')
        if (isProject) {
          refs.push(
            isExternal
              ? { source: 'external', token, path: fullPath, dir: false }
              : { source: 'project', token, path: fullPath, dir: false },
          )
        }
        return token
      })
      if (!isProject && refs.length > 0) {
        notify.warn({ title: '全局提示词不能携带项目路径引用', description: '已按纯文本保存正文。' })
        refs.length = 0
      }
      await window.nioma.library.save({
        kind: 'template',
        scope: isProject ? 'project' : 'global',
        ...(isProject && activeProjectId ? { projectId: activeProjectId } : {}),
        body,
        ...(refs.length ? { refs } : {}),
        ...(inputs.length ? { attachments: inputs } : {}),
      })
      notify.success({ title: '已保存为提示词' })
    } catch (cause) {
      notify.error({ title: '保存失败', description: formatIpcError(cause), durationMs: 6000 })
    }
  }


  /** 标题下的一句话状态：通用助手关闭工具后与 Chat 一样标注「纯对话」。 */
  const headerSummary =
    channels === null
      ? '正在加载模型渠道…'
      : !selectedChannel
        ? activeSession?.channelId
          ? '原模型渠道已不可用，请在输入框左侧重新选择'
          : '尚未配置模型渠道'
        : !toolsOn
          ? '纯对话，不执行文件与命令（可在本会话重新开启工具）'
          : generalSession
            ? '通用助手 · 工具自动（读写限本次会话工作目录）'
            : '文件与命令工具已启用'

  return (
    <section
      className="chat"
      data-state={messageState}
    >
      {executionDetails && executionDetails.sessionId === activeSessionId && (
        <ExecutionDetails
          key={`${executionDetails.sessionId}:${executionDetails.runId}`}
          sessionId={executionDetails.sessionId}
          runId={executionDetails.runId}
          close={() => setExecutionDetails(null)}
        />
      )}
      <header className="chat-header">
        <div className="chat-heading">
          <h1>对话</h1>
          <p className="muted">
            {headerSummary}
          </p>
        </div>
        <div className="chat-header-actions">
          {/* 授权清单只在真有“本会话”授权时自渲染，没有时头部不添空入口。 */}
          <SessionGrants sessionId={activeSessionId} />
          <MessageNav
            messages={messages}
            enabled={messageNavEnabled}
            minCount={messageNavMinCount}
            onJump={jumpToMessage}
          />
          <Tooltip label="搜索对话 (⌘F)">
            <Button
              variant="ghost"
              className="ghost chat-search"
              onClick={() => setSearchOpen(true)}
              aria-label="搜索对话"
            >
              <SearchIcon />搜索
            </Button>
          </Tooltip>
          {scope === 'project' && activeSessionId ? (
            <Tooltip label="把当前对话沉淀为可复用的 Nioma 插件：把起步提示词写进输入框，由内置插件创作技能生成到项目 plugins/ 目录，再到插件中心「导入本地目录」">
              <Button
                variant="ghost"
                className="ghost chat-plugins"
                onClick={saveWorkflowAsPlugin}
              >
                <PluginsIcon />存为插件
              </Button>
            </Tooltip>
          ) : null}
          {generalSession && activeSessionId ? (
            <Tooltip label="在文件管理器中打开本会话的工作目录（报告等产物在这里）">
              <Button
                variant="ghost"
                className="ghost chat-open-workspace"
                onClick={() => void openWorkspaceDir()}
              >
                <FolderIcon />工作目录
              </Button>
            </Tooltip>
          ) : null}
          {generalSession && activeSessionId ? (
            <Tooltip label="把当前任务转交到一个已登记项目：只预填到草稿，由你检查后发送">
              <Button
                variant="ghost"
                className="ghost chat-handoff"
                onClick={() => setHandoffOpen(true)}
              >
                <ForkIcon />转交到项目
              </Button>
            </Tooltip>
          ) : null}
          <Tooltip label="把当前对话导出为 Markdown（本地生成，不上传）">
            <Button
              variant="ghost"
              className="ghost chat-download"
              disabled={!activeSessionId}
              onClick={() => void exportSession('markdown')}
            >
              <DownloadIcon />导出
            </Button>
          </Tooltip>
        </div>
      </header>

      {activeSession?.workerTaskId ? (
        <div className="alert">
          本会话由外部 Agent 通过 MCP 下发（任务 {activeSession.workerTaskId}）。外部发起的消息标为「外部下发」，
          你在这里的发言仍是普通用户消息；任务记录在「设置 → 外部接管」。
        </div>
      ) : null}

      {channels !== null && !selectedChannel ? (
        <div className="alert error">
          {activeSession?.channelId
            ? '当前会话绑定的渠道已被删除，请在对话顶部重新选择。'
            : '请先在「设置 → 模型渠道」添加渠道并填入 API Key。'}
        </div>
      ) : null}

      <div className="messages-wrap">
        <div className="messages" ref={scrollRef} onScroll={handleScroll}>
        {messages.length === 0 ? (
          activeSessionId && (!chat || !chat.loaded) ? (
            // First open after launch while the log is still being read;
            // never show the "send a message" empty state here — that is
            // exactly what flashed over real conversations on switching.
            <div className="empty">
              <p>正在加载会话…</p>
            </div>
          ) : (
            <ChatWelcome key={mode} mode={mode} hasProject={!!project} />
          )
        ) : (
          <>
            {hiddenHistoryCount > 0 ? (
              <div className="history-more">
                <Button
                  variant="ghost"
                  className="history-more-button"
                  onClick={loadEarlierHistory}
                >
                  加载更早的 {hiddenHistoryCount} 条消息
                </Button>
              </div>
            ) : null}
            <HistoryMessageList
              messages={visibleHistory}
              turnNumbers={turnNumbers}
              activeSessionId={activeSessionId}
              project={project}
              byPath={byPath}
              external={external}
              status={status}
              thinkingBusyId={thinkingBusyId}
              copied={copied}
              forkingBusy={forking !== null}
              rewindingBusy={rewinding !== null}
              reverting={reverting}
              changedFileMenu={changedFileMenu}
              measureHistoryRow={measureHistoryRow}
              actionsRef={historyActions}
              setExecutionDetails={setExecutionDetails}
              setGallery={setGallery}
            />
            {streamingLast ? (
              <MessageArticle
                key={streamingLast.id}
                message={streamingLast}
                turnNumber={
                  streamingLast.turnId ? turnNumbers.get(streamingLast.turnId) : undefined
                }
                streaming
                liveToolSteps={toolSteps}
                busy={thinkingBusyId === streamingLast.id}
                consulting={consulting}
                copyState={
                  copied?.id === streamingLast.id ? (copied.ok ? 'ok' : 'fail') : null
                }
                forkingBusy={forking !== null}
                rewindingBusy={rewinding !== null}
                reverting={reverting}
                runBusy={status === 'streaming'}
                elapsedSeconds={elapsedSeconds}
                activeSessionId={activeSessionId}
                project={project}
                byPath={byPath}
                external={external}
                changedFileMenu={changedFileMenu}
                measureHistoryRow={measureHistoryRow}
                actionsRef={historyActions}
                setExecutionDetails={setExecutionDetails}
                setGallery={setGallery}
              />
            ) : null}
          </>
        )}
        </div>

        {showJump ? (
          <Button className="jump-latest" onClick={scrollToLatest}>
            <span aria-hidden="true">↓</span>回到最新
          </Button>
        ) : null}
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <SessionTaskPanel
        sessionId={draftSessionId}
        busy={status === 'running' || status === 'streaming'}
      />

      <ChatComposer
        mode={mode}
        draftKey={draftKey}
        draftSessionId={draftSessionId}
        messageCount={messages.length}
        lastTurnId={messages.at(-1)?.turnId}
        activeProject={project}
        activeProjectId={project?.id ?? null}
        fileTree={fileTree}
        generatedTree={generatedTree}
        byPath={byPath}
        textareaRef={textareaRef}
        lock={composerLock}
        readonlyHint={readonlyChild ? '追问结果仅保留在当前会话' : undefined}
        hasChips={!!(pickedDrafts.length || quoteDrafts.length)}
        projectName={project?.name}
        checks={checks}
        saveChecks={commands => {
          if (project) setVerification(prev => ({ ...prev, [project.id]: commands }))
        }}
        ensureSession={ensureSession}
        setAttachmentBusy={setAttachmentBusy}
        setGallery={setGallery}
        writeDraft={writeDraft}
        submit={(text, paths, attachments, files) =>
          sendText(text, { referencedPaths: paths, attachments, originDraftKey: draftKey, selected: files })}
        toolbar={{
          status,
          consulting: chat?.consulting ?? null,
          compacting,
          attachmentBusy,
          toolSteps,
          showExpert: toolsOn,
          experts: expertOptions,
          expertId: sessionExpertId,
          onSelectExpert: (expertId) => void selectSessionExpert(expertId),
          modelReady: Boolean(selectedChannel),
          showMcp: toolsOn,
          mcpBusy: mcpSaving,
          channels,
          selectedChannelId: selectedChannel?.id ?? null,
          selectedModelId: selectedModelId || null,
          channelSaving,
          modelLockedReason,
          mcpServers,
          mcpChoice,
          showSkills: toolsOn,
          skills,
          skillPins,
          skillsBusy: skillsSaving,
          onSelectSkillPins: (next) => void changeSkillPins(next),
          showPlugins: toolsOn,
          plugins,
          pluginPins,
          pluginsBusy: pluginsSaving,
          onSelectPluginPins: (next) => void changePluginPins(next),
          onInsertPluginCommand: insertPluginCommand,
          sessionId: activeSessionId,
          showAutoMode: scope === 'project' && Boolean(activeSessionId) && !childLocked,
          autoMode,
          autoModeBusy,
          onToggleAutoMode: () => void toggleAutoMode(),
          showToolsMode: generalSession && Boolean(activeSessionId),
          toolsMode,
          toolsBusy,
          toolsLocked,
          onSelectToolsMode: (next) => void changeToolsMode(next),
          context: chat?.liveUsage?.context ?? chat?.context,
          usage: status === 'streaming' || status === 'running' ? chat?.liveUsage : latestUsage,
          contextNotice: chat?.contextNotice ?? '',
          contextError: chat?.contextError ?? '',
          lastCompaction: chat?.lastCompaction,
          canCompact: Boolean(activeSessionId) && messages.length > 0,
          onPickAttachments: () => void pickAttachments(),
          onStop: () => void stop(),
          onSelectMcp: (next) => void changeMcp(next),
          onSelectModel: (channelId, modelId) => void changeChannel(channelId, modelId),
        }}
      >
        {attachmentBusy ||
        pickedDrafts.length > 0 ||
        quoteDrafts.length > 0 ? (
          <div className="composer-chips" aria-label="本轮已选内容">
            {quoteDrafts.map((draft, index) => (
              <ComposerQuoteChip
                key={draft.id}
                draft={draft}
                index={index}
                onRemove={() => removeQuoteDraft(draft.id)}
              />
            ))}
            {/*
             * 每条已选元素是一张两行卡片：元素事实一行，批注一行。
             * 批注会同步到页面 badge 与发送内容；在批注框回车即单独发送该条。
             */}
            {pickedDrafts.map((draft, index) => (
              <PickedDraftCard
                key={draft.id}
                draft={draft}
                index={index}
                total={pickedDrafts.length}
                disabled={status === 'streaming' || compacting}
                onRemove={() => removePickedDraft(draft.id)}
                onNote={(note) => updatePickedNote(draft.id, note)}
                onSend={(text) => {
                  void sendText(text, { onlyDrafts: [draft] })
                }}
              />
            ))}
            {attachmentBusy ? <span className="attachment-busy">正在保存附件…</span> : null}
          </div>
        ) : null}
      </ChatComposer>

      {gallery && activeSessionId ? (
        <AttachmentLightbox
          sessionId={activeSessionId}
          items={gallery.items}
          index={gallery.index}
          onIndexChange={(index) =>
            setGallery((current) => (current ? { ...current, index } : current))
          }
          onClose={() => setGallery(null)}
        />
      ) : null}
      <RevertConflictDialog
        open={revertConflict !== null}
        plans={revertConflict?.plans ?? []}
        busy={reverting !== null}
        canMergeAll={
          (revertConflict?.plans.length ?? 0) > 0 &&
          revertConflict!.plans.every((plan) => plan.canMerge === true)
        }
        onClose={() => setRevertConflict(null)}
        onOverwrite={() =>
          revertConflict &&
          void (revertConflict.path
            ? revert(revertConflict.turnId, revertConflict.path, 'overwrite')
            : revertTurn(revertConflict.turnId, 'overwrite'))
        }
        onMerge={() =>
          revertConflict &&
          void (revertConflict.path
            ? revert(revertConflict.turnId, revertConflict.path, 'merge')
            : revertTurn(revertConflict.turnId, 'merge'))
        }
      />
      <SelectionToolbar
        containerRef={scrollRef}
        onQuote={handleQuoteSelection}
        onSearch={handleSearchSelection}
      />
      <HandoffDialog open={handoffOpen} onClose={() => setHandoffOpen(false)} />
    </section>
  )
}

interface ChatActions {
  copyMessage: (message: ChatMessage) => Promise<void>
  quoteMessage: (message: ChatMessage) => void
  saveMessageAsTemplate: (message: ChatMessage) => Promise<void>
  forkFrom: (message: ChatMessage) => Promise<void>
  rewindFrom: (message: ChatMessage) => Promise<void>
  loadThinking: (message: ChatMessage) => Promise<void>
  openGeneratedFile: (file: string) => void
  openMessageFile: (entry: MessagePath | AttachmentInfo) => void
  revert: (turnId: string, path: string, strategy?: 'overwrite' | 'merge') => Promise<void>
  revertTurn: (turnId: string, strategy?: 'overwrite' | 'merge') => Promise<void>
  openChangedFile: (file: ChangedFile) => boolean
  retry: (assistantMessageId: string) => Promise<void>
}

type GalleryState = { items: AttachmentInfo[]; index: number }

interface MessageArticleProps {
  message: ChatMessage
  turnNumber?: number
  streaming: boolean
  liveToolSteps?: ToolStep[]
  busy: boolean
  consulting: { expertName: string } | null
  copyState: 'ok' | 'fail' | null
  forkingBusy: boolean
  rewindingBusy: boolean
  reverting: string | null
  runBusy: boolean
  elapsedSeconds: number
  activeSessionId: string | null
  project: { id: string; root: string } | null
  byPath: Map<string, FlatEntry>
  external: Map<string, MessagePath>
  changedFileMenu: (file: ChangedFile) => MenuItem[]
  measureHistoryRow?: (row: HTMLElement | null) => void
  actionsRef: MutableRefObject<ChatActions>
  setExecutionDetails: (value: { sessionId: string; runId: string } | null) => void
  setGallery: Dispatch<SetStateAction<GalleryState | null>>
}

/**
 * 单条消息的纯展示组件（memo）。
 *
 * key 为消息 id，历史消息对象引用在流式增量期间保持不变；只有流式最后一条
 * 或当前消息自身状态变化时才会重渲染，历史消息里的 Markdown 解析、代码块
 * 布局与工具卡片不再随每次 token 增量重复执行。
 */
const MessageArticle = memo(function MessageArticle({
  message,
  turnNumber,
  streaming,
  liveToolSteps,
  busy,
  consulting,
  copyState,
  forkingBusy,
  rewindingBusy,
  reverting,
  runBusy,
  elapsedSeconds,
  activeSessionId,
  project,
  byPath,
  external,
  changedFileMenu,
  measureHistoryRow,
  actionsRef,
  setExecutionDetails,
  setGallery,
}: MessageArticleProps): React.JSX.Element {
  const actions = actionsRef
  const toolSteps = streaming ? (liveToolSteps ?? EMPTY_STEPS) : (message.steps ?? EMPTY_STEPS)

  function renderMessageActions(): React.JSX.Element {
    const disabled = runBusy
    const canQuote = message.text.trim().length > 0
    const timelineEnabled = typeof window.nioma.agent?.getExecutionTimeline === 'function'
    const executionRun =
      timelineEnabled &&
      message.role === 'assistant' &&
      message.turnId &&
      !message.turnId.startsWith('pending-') &&
      activeSessionId
        ? { sessionId: activeSessionId, runId: message.turnId }
        : null
    const copyLabel =
      copyState === 'ok'
        ? '已复制'
        : copyState === 'fail'
          ? '复制失败'
          : '复制这条消息全文'

    return (
      <div className="message-actions">
        {executionRun ? (
          <Button
            variant="ghost"
            className="inspect-prompt execution-details-entry"
            onClick={() => setExecutionDetails(executionRun)}
          >
            执行详情
          </Button>
        ) : null}
        <Tooltip label={copyLabel}>
          <button
            type="button"
            className="ghost message-copy"
            disabled={message.status === 'streaming'}
            onClick={() => void actions.current.copyMessage(message)}
            aria-label={copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
          >
            {copyState === 'ok' ? <CheckIcon /> : copyState === 'fail' ? <AlertIcon /> : <CopyIcon />}
          </button>
        </Tooltip>
        {message.role === 'user' ? (
          <Tooltip label="另存为提示词模板（保存前会列出无法恢复的上下文）">
            <Button
              variant="ghost"
              className="message-save-template"
              onClick={() => void actions.current.saveMessageAsTemplate(message)}
            >
              存为提示词
            </Button>
          </Tooltip>
        ) : null}
        <Tooltip label={canQuote ? '引用这条消息到输入框' : '这条消息没有可引用的文字'}>
          <button
            type="button"
            className="ghost message-quote-action"
            disabled={message.status === 'streaming' || !canQuote}
            onClick={() => actions.current.quoteMessage(message)}
            aria-label="引用这条消息"
          >
            <QuoteIcon />
          </button>
        </Tooltip>
        {message.role === 'assistant' && message.turnId ? (
          <>
            <Tooltip label="从这轮分叉 · 复制成一条新会话，换方向继续">
              <button
                type="button"
                className="ghost message-fork"
                disabled={disabled || forkingBusy}
                onClick={() => void actions.current.forkFrom(message)}
                aria-label="从这轮分叉"
              >
                <ForkIcon />
              </button>
            </Tooltip>
            <Tooltip label="重做这一轮 · 这轮及之后的对话移出当前分支，提问放回输入框">
              <button
                type="button"
                className="ghost message-rewind"
                disabled={disabled || rewindingBusy}
                onClick={() => void actions.current.rewindFrom(message)}
                aria-label="重做这一轮"
              >
                <RewindIcon />
              </button>
            </Tooltip>
          </>
        ) : null}
      </div>
    )
  }

  return (
    <article
      key={message.id}
      ref={streaming ? undefined : measureHistoryRow}
      className={`message ${message.role}`}
      data-message-id={message.id}
      data-message-role={message.role}
      {...(message.turnId ? { 'data-turn-id': message.turnId } : {})}
      {...(turnNumber !== undefined ? { 'data-turn-number': turnNumber } : {})}
    >
      <MessageAvatar role={message.role} />
      <div className="message-body">
        <div className="message-role">
          {message.role === 'user' ? (
            message.source === 'worker' ? (
              <>
                外部下发
                <span className="worker-turn-tag">MCP</span>
              </>
            ) : (
              '你'
            )
          ) : (
            'Nioma'
          )}
        </div>
        {message.role === 'assistant' ? (
          <ThinkingStepsFlow
            message={message}
            toolSteps={toolSteps}
            streaming={streaming}
            busy={busy}
            onLoad={(item) => void actions.current.loadThinking(item)}
            sessionId={activeSessionId ?? undefined}
            onOpenFile={(file) => actions.current.openGeneratedFile(file)}
          />
        ) : null}
        {message.role === 'user' && message.advisor ? (
          <div className="message-advisor">
            <div className="message-advisor-head">
              <span className="message-advisor-tag">顾问建议</span>
              <span className="message-advisor-name">{message.advisor.expertName}</span>
            </div>
            <div className="message-text markdown">
              <Markdown text={message.advisor.advice} />
            </div>
          </div>
        ) : null}
        {message.role === 'user' ? <MessageQuotes quotes={message.quotes} /> : null}
        <div className={`message-text${message.role === 'assistant' ? ' markdown' : ''}`}>
          {message.role === 'assistant' ? (
            message.text ? (
              <StreamingMarkdown text={message.text} />
            ) : message.status === 'streaming' ? (
              message.thinking ? (
                ''
              ) : consulting ? (
                `正在征求 ${consulting.expertName} 的意见…`
              ) : (
                '思考中…'
              )
            ) : (
              ''
            )
          ) : message.text || message.attachments?.length ? (
            <MessageFiles
              text={message.text}
              attachments={message.attachments}
              sessionId={activeSessionId ?? ''}
              projectId={project?.id}
              byPath={byPath}
              external={external}
              onOpen={(file) => actions.current.openMessageFile(file)}
              onPreview={setGallery}
            />
          ) : (message.pickedElements?.length ?? 0) > 0 ? (
            <span className="message-text-muted">看这个元素</span>
          ) : (message.quotes?.length ?? 0) > 0 ? (
            <span className="message-text-muted">关于引用的内容</span>
          ) : null}
        </div>
        {(message.pickedElements ?? []).map((picked) => (
          <div className="message-picked" key={picked.selector}>
            <span className="message-picked-dot" aria-hidden="true" />
            <span className="message-picked-label">{picked.label}</span>
            <code className="message-picked-selector">{picked.selector}</code>
            {picked.source ? (
              <span className="message-picked-source">
                {picked.source.path.split('/').pop()}
                {picked.source.line > 0 ? `:${picked.source.line}` : ''}
              </span>
            ) : null}
            {picked.note ? <span className="message-picked-note">{picked.note}</span> : null}
          </div>
        ))}
        <TurnChanges
          turnId={message.turnId}
          changes={message.changes}
          reverting={reverting}
          disabled={runBusy}
          onRevert={(turnId, path) => void actions.current.revert(turnId, path)}
          onRevertTurn={(turnId) => void actions.current.revertTurn(turnId)}
          rootPath={project?.root}
          onOpenFile={(file) => actions.current.openChangedFile(file)}
          onFileMenu={changedFileMenu}
        />
        <TurnDeliverables deliverables={message.deliverables} changes={message.changes ?? []} />
        {message.role === 'assistant' && message.outcome ? (
          <TurnOutcomeBadge outcome={message.outcome} />
        ) : null}
        {message.role === 'assistant' && message.delegation ? (
          <TurnDelegationSummary summary={message.delegation} />
        ) : null}
        <TurnInteractions interactions={message.interactions} />
        <div className="message-foot">
          {message.role === 'assistant' && message.modelId ? (
            <span className="message-meta message-model" title={`本轮使用的模型：${message.modelId}`}>
              {message.modelId}
            </span>
          ) : null}
          {message.role === 'assistant' && message.status && message.status !== 'streaming' ? (
            <div className={`message-status ${message.status}`}>
              {statusLabel(message.status)}
              {message.status === 'failed' ||
              message.status === 'stopped' ||
              message.status === 'interrupted' ? (
                <Tooltip label="重新发送这一轮的输入">
                  <button
                    type="button"
                    className="ghost message-retry"
                    disabled={runBusy}
                    onClick={() => void actions.current.retry(message.id)}
                  >
                    重试
                  </button>
                </Tooltip>
              ) : null}
            </div>
          ) : null}
          {message.role === 'assistant' &&
          message.status === 'streaming' &&
          message.startedAt ? (
            <TurnClock startedAt={message.startedAt} tick={elapsedSeconds} />
          ) : null}
          {message.role === 'assistant' &&
          message.status !== 'streaming' &&
          typeof message.durationMs === 'number' ? (
            <span className="message-meta">
              耗时 {formatDurationMs(message.durationMs)}
              {message.startedAt !== undefined ? (
                <span className="message-meta-clock">{formatDateTime(message.startedAt)}</span>
              ) : null}
            </span>
          ) : null}
          {message.role === 'user' &&
          message.startedAt !== undefined &&
          Number.isFinite(message.startedAt) ? (
            <time
              className="message-meta message-meta-sent"
              dateTime={new Date(message.startedAt).toISOString()}
            >
              {formatDateTime(message.startedAt)}
            </time>
          ) : null}
          {renderMessageActions()}
        </div>
      </div>
    </article>
  )
})

interface HistoryMessageListProps {
  messages: ChatMessage[]
  turnNumbers: Map<string, number>
  activeSessionId: string | null
  project: { id: string; root: string } | null
  byPath: Map<string, FlatEntry>
  external: Map<string, MessagePath>
  status: ChatStatus
  thinkingBusyId: string | null
  copied: { id: string; ok: boolean } | null
  forkingBusy: boolean
  rewindingBusy: boolean
  reverting: string | null
  changedFileMenu: (file: ChangedFile) => MenuItem[]
  measureHistoryRow?: (row: HTMLElement | null) => void
  actionsRef: MutableRefObject<ChatActions>
  setExecutionDetails: (value: { sessionId: string; runId: string } | null) => void
  setGallery: Dispatch<SetStateAction<GalleryState | null>>
}

/**
 * 已完成历史消息列表（memo）：流式增量期间 props 引用保持不变，
 * 整个列表连 map 都不再执行。
 */
const HistoryMessageList = memo(function HistoryMessageList(
  props: HistoryMessageListProps,
): React.JSX.Element {
  return (
    <>
      {props.messages.map((message) => (
        <MessageArticle
          key={message.id}
          message={message}
          turnNumber={message.turnId ? props.turnNumbers.get(message.turnId) : undefined}
          streaming={false}
          busy={props.thinkingBusyId === message.id}
          consulting={null}
          copyState={
            props.copied?.id === message.id ? (props.copied.ok ? 'ok' : 'fail') : null
          }
          forkingBusy={props.forkingBusy}
          rewindingBusy={props.rewindingBusy}
          reverting={props.reverting}
          runBusy={props.status === 'streaming'}
          elapsedSeconds={0}
          activeSessionId={props.activeSessionId}
          project={props.project}
          byPath={props.byPath}
          external={props.external}
          changedFileMenu={props.changedFileMenu}
          measureHistoryRow={props.measureHistoryRow}
          actionsRef={props.actionsRef}
          setExecutionDetails={props.setExecutionDetails}
          setGallery={props.setGallery}
        />
      ))}
    </>
  )
})

/**
 * 已选元素卡片：元素事实一行 + 批注/操作一行。
 *
 * 批注随输入即时保存（atom 同步），页面 badge 经防抖后重绘；
 * 「发送」「这是什么」等按钮以该条草稿单独发送，不动其余草稿。
 */
function PickedDraftCard({
  draft,
  index,
  total,
  disabled,
  onRemove,
  onNote,
  onSend,
}: {
  draft: PickedElementDraft
  index: number
  total: number
  disabled: boolean
  onRemove: () => void
  onNote: (note: string) => void
  onSend: (text: string) => void
}): React.JSX.Element {
  const source = draft.element.source
  return (
    <div className="picked-row">
      <div className="picked-row-head">
        {total > 1 ? <span className="picked-row-index">{index + 1}</span> : null}
        <span className="picked-chip" title={draft.element.selector}>
          <span className="picked-chip-dot" aria-hidden="true" />
          <span className="picked-chip-label">
            {draft.element.componentChain[0] ?? draft.element.tag}
          </span>
          <code className="picked-chip-selector">{draft.element.selector}</code>
          {source ? (
            <span className="picked-chip-source">
              {/* line 为 0 表示只有文件级定位（Vue 拿不到行号），不要显示 :0。 */}
              {source.path.split('/').pop()}
              {source.line > 0 ? `:${source.line}` : ''}
            </span>
          ) : null}
        </span>
        <button
          type="button"
          className="picked-chip-remove"
          onClick={onRemove}
          aria-label={`移除第 ${index + 1} 处元素`}
        >
          ×
        </button>
      </div>
      <div className="picked-row-body">
        <input
          className="picked-note-input"
          value={draft.note}
          onChange={(event) => onNote(event.target.value)}
          onKeyDown={(event) => {
            // 在批注框里回车 = 以当前批注单独发送，不用先点回输入框。
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              if (!disabled && draft.note.trim()) onSend(draft.note.trim())
            }
          }}
          placeholder="批注：要改什么 / 想问什么（回车单独发送这条）"
          aria-label={`第 ${index + 1} 处元素的批注`}
          spellCheck={false}
        />
      </div>
    </div>
  )
}
