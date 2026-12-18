import { projectDropPath } from '../lib/reference-drop'
import { TurnActions, useTurnQueue } from './TurnActions'
import { atomWithStorage } from 'jotai/utils'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore, useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  ChangedFile,
  ChannelPublic,
  FileNode,
  RevertFilePlan,
  SelectionQuote,
  ToolStep,
  TurnDeliverable,
  TurnInteraction,
} from '@nioma/protocol'
import {
  AUTO_ALL_SIGNATURE,
  clampSelectionQuoteText,
  MAX_SELECTION_QUOTES,
  MAX_SELECTION_QUOTE_CHARS,
} from '@nioma/protocol'
import {
  getSessionChat,
  updateSessionChat,
  type ChatMessage,
  type ChatStatus,
} from '../atoms/chat-atoms'
import { activeChatAtom } from '../atoms/active-chat'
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
import { Tooltip, confirm, notify, type MenuItem } from '../ui'
import { checkDeliverables, pickChannelModel } from '@nioma/protocol'
import type { McpSessionChoice } from '@nioma/protocol'
import { isImeConfirmationKey } from '../lib/ime'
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
import { bumpGrantsRevision, grantsRevisionAtom } from '../atoms/interaction-atoms'
import {
  draftsAtom,
  inlineFilesAtom,
  sidePanelTabAtom,
  composerReferenceAtom,
  clampMessageNavMinCount,
  focusTurnAtom,
  messageNavEnabledAtom,
  messageNavMinCountAtom,
  mergeComposerDraftAtom,
  type PickedElementDraft,
  searchOpenAtom,
  searchQuerySeedAtom,
  sidePanelCollapsedAtom,
} from '../atoms/ui-atoms'
import {
  sessionPickedDraftsAtom,
  removeSessionPickedElementAtom,
  updateSessionPickedNoteAtom,
} from '../atoms/picked-drafts'
import {
  addSessionQuoteDraftAtom,
  clearSessionQuoteDraftsAtom,
  quoteDraftsPayload,
  removeSessionQuoteDraftAtom,
  sessionQuoteDraftsAtom,
} from '../atoms/quote-drafts'
import { MessageFiles } from './MessageFiles'
import { folderTargetAtom } from '../lib/folder-reveal'
import { externalMessagePaths, type MessagePath } from '../lib/message-paths'
import { activePreviewIdAtom, projectPreviewTab, attachmentPreviewTab, referencePreviewTab, generatedPreviewTab, openPreviewTabAtom } from '../atoms/preview-atoms'
import { changedFilePreviewTab } from '../lib/change-preview'
import {
  openPreviewTabWithSystem,
  revealPreviewTabInFileManager,
} from '../lib/preview-actions'
import { useGeneratedRoot } from '../lib/use-generated-root'
import { mcpSnapshotAtom, refreshMcpAtom } from '../atoms/mcp-atoms'
import { refreshSkillsAtom, skillsSnapshotAtom } from '../atoms/skill-atoms'
import { defaultMcpChoiceFor } from '../lib/mcp-choice'
import { SessionTaskPanel } from './SessionTaskPanel'
import { MessageNav } from './MessageNav'
import { MessageAvatar } from './MessageAvatar'
import { composerDraftKey, persistDraft } from '../lib/composer-drafts'
import { clampScrollTop, flushScroll, isNearBottom, rememberScrollPosition, scrollPositionFor } from '../lib/session-scroll'
import { formatIpcError } from '../lib/ipc-error'
import { pushMessage } from '../atoms/message-atoms'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_RUN_ATTACHMENTS,
  notifyAttachmentsChanged,
  readFileAsBase64,
  splitTransferFiles,
  shouldCreateTextAttachment,
  subscribeAttachmentsChanged,
} from '../lib/attachments'
import {
  activeMentionQuery,
  flattenTree,
  looksLikeStaleSelection,
  mergeMentionTrees,
  mentionCaretStep,
  mentionSpans,
  formatProjectMention,
  removeMention,
  resolveMentions,
  spanningMention,
  stripDanglingMention,
  type FlatEntry,
} from '../lib/mentions'
import {
  buildMentionForest,
  childRowIndex,
  DEFAULT_MENTION_ROW_LIMIT,
  mentionRows,
  parentRowIndex,
  type MentionRow,
} from '../lib/mention-tree'
import { Markdown } from './Markdown'
import { TurnDeliverables, TurnInteractions, statusLabel } from './TurnMeta'
import { ChangeItems, TurnChanges } from './ChangeItems'
import { RevertConflictDialog } from './RevertConflictDialog'
import { ThinkingStepsFlow, TurnClock } from './ToolActivity'
import { ComposerToolbar } from './ComposerToolbar'
import { SelectionToolbar, type SelectionSnapshot } from './SelectionToolbar'
import { ComposerQuoteChip, MessageQuotes } from './QuoteViews'
import {
  AlertIcon,
  AttachIcon,
  ChatWelcome,
  CheckIcon,
  CopyIcon,
  ForkIcon,
  QuoteIcon,
  RewindIcon,
  SendIcon,
  StopIcon,
} from './ChatChrome'
import { ModelSelector } from './ModelSelector'
import {
  PANEL_TYPE, expandFiles, inlineFile, inlineSpans, insertFiles, snapSelection, takePanelItem,
  draftFileRefs, restoreInlineFiles,
} from '../lib/composer-files'
import { SearchIcon } from '../ui/icons'
import { FileIcon } from './FileIcon'
import { AttachmentLightbox } from './AttachmentLightbox'
import { MentionPicker, type MentionPickMode } from './MentionPicker'
import { activeExpertQuery, resolveExpertMention } from '../lib/expert-mention'
import { ContextMeter } from './ContextMeter'
import { SessionGrants } from './SessionGrants'
import { getGreeting, pickTip, type WelcomeMode } from '../lib/welcome'
import { buildChangeTree, changeStats, type ChangeTreeNode } from '../lib/change-tree'
import { formatClockTime, formatDurationMs } from '../lib/relative-time'

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_STEPS: ToolStep[] = []
/** 没展开任何目录时的展开集：共用一份空集，避免每次重置都新建 Set。 */
const EMPTY_EXPANDED: ReadonlySet<string> = new Set<string>()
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
  /** 每条消息所属的轮次序号（从 1 开始）；划词引用时随来源一起记下。 */
  const turnNumbers = useMemo(() => {
    const map = new Map<string, number>()
    let ordinal = 0
    for (const message of messages) {
      if (message.role !== 'user') continue
      ordinal += 1
      if (message.turnId) map.set(message.turnId, ordinal)
    }
    return map
  }, [messages])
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
  /**
   * 执行子会话不接受追加指令（与主进程的守卫同一条规则）。
   *
   * 界面先拦一道是为了让原因可见：否则用户打完一段字、点发送才收到一条报错。
   * 真正的判定仍在主进程，渲染层不是安全边界。
   */
  const setSessions = useSetAtom(sessionsAtom)
  const activeSession = sessions.find((session) => session.id === activeSessionId)
  /**
   * 执行子会话不接受追加指令（与主进程的守卫同一条规则）。
   *
   * 界面先拦一道是为了让原因可见：否则用户打完一段字、点发送才收到一条报错。
   * 真正的判定仍在主进程，渲染层不是安全边界。
   */
  const childLocked =
    activeSession?.origin === 'child' && activeSession.childWriteScope === 'project-write'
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
  const [drafts, setDrafts] = useAtom(draftsAtom)
  /** 把没发出去的文本放回草稿桶（目标桶已有内容时不覆盖）。 */
  const mergeDraft = useSetAtom(mergeComposerDraftAtom)
  // The active session lags one frame behind a mode flip (SessionList re-selects
  // the visible session in an effect), so only a session that actually belongs
  // to this mode may own the composer — otherwise the Agent/Chat switch would
  // briefly paint the other mode's draft into the box.
  const draftSessionId = activeSession?.mode === mode ? activeSession.id : null
  const draftKey = composerDraftKey(draftSessionId, mode)
  // The atom is the single source: it is hydrated from the main-process
  // bootstrap once at module load, so a restart shows the unsent text in the
  // very first frame and no render ever touches the disk.
  const input = drafts[draftKey] ?? ''
  /** Write one bucket explicitly: callers that clear after an await must not
   *  depend on whichever conversation is active by then. Every bucket persists,
   *  including `new:<mode>` — a prompt typed before any session exists has to
   *  come back after a restart too. */
  function writeDraft(key: string, value: string): void {
    setDrafts((previous) => ({ ...previous, [key]: value }))
    persistDraft(key, value, draftFileRefs(value, store.get(inlineFilesAtom)[key] ?? []))
  }
  function updateInput(value: string): void {
    writeDraft(draftKey, value)
  }

  const store = useStore()
  const inlineFiles = useAtomValue(inlineFilesAtom)[draftKey] ?? []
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
  const inline = inlineSpans(input, inlineFiles)
  const selected = [...new Set(inline.flatMap(span => span.ref ? [span.ref] : []))]
  const pendingAttachments = selected.flatMap(ref => ref.item ? [ref.item] : [])
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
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
  const grantsRevision = useAtomValue(grantsRevisionAtom)
  const runStartedAt = useRef<number | null>(null)
  const pendingImages = useMemo(
    () => pendingAttachments.filter((attachment) => attachment.kind === 'image'),
    [pendingAttachments],
  )

  /* --- @-mention picker state (agent mode with a bound project) --- */
  const projects = useAtomValue(projectsAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const activeProject = projects.find((item) => item.id === activeProjectId) ?? null
  const mentionEnabled = mode === 'agent' && activeProject !== null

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
    if (mode !== 'agent') return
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

  /** `#` 弹层：光标正停在一个 `#` token 上时打开；与 `@` 文件引用各自独立。 */
  const [hashMention, setHashMention] = useState<{ query: string; at: number; index: number } | null>(
    null,
  )
  const hashRows = useMemo(() => {
    if (!hashMention) return []
    const query = hashMention.query.trim().toLowerCase()
    return expertOptions
      .filter((expert) => !query || expert.name.toLowerCase().includes(query))
      .slice(0, 8)
  }, [hashMention, expertOptions])

  // 改动文件点击直接在侧栏开预览：项目内走项目通道，生成目录走会话通道；
  // 归类不出来（返回 false）时 ChangeItems 回退到内联 diff。
  const generatedRoot = useGeneratedRoot(activeSessionId)
  const openPreview = useSetAtom(openPreviewTabAtom)
  const setSidePanelCollapsed = useSetAtom(sidePanelCollapsedAtom)
  const setFolder = useSetAtom(folderTargetAtom)
  const externalTokens = useMemo(() => messages.filter(m => m.role === 'user' && m.text.includes('@"'))
    .map(m => m.text).join('\n'), [messages])
  const [external, setExternal] = useState(new Map<string, MessagePath>())
  useEffect(() => {
    setExternal(new Map())
    if (!activeSessionId || mode !== 'agent' || !externalTokens) return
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
  }, [activeSessionId, mode, externalTokens])

  function openMessageFile(entry: MessagePath | AttachmentInfo): void {
    if (!activeSessionId) return
    setSidePanelCollapsed(false)
    if ('id' in entry) {
      openPreview(attachmentPreviewTab(activeSessionId, entry.id, entry.name))
    } else if (entry.type === 'dir') {
      const scope = entry.source === 'project' ? activeProjectId : activeSessionId
      if (!scope) return
      store.set(activePreviewIdAtom, null)
      store.set(sidePanelTabAtom, 'files')
      setFolder({ source: entry.source, scope, path: entry.path, referenceId: entry.referenceId })
    } else if (entry.source === 'project' && activeProjectId) {
      openPreview(projectPreviewTab(activeProjectId, entry.path))
    } else if (entry.source === 'generated') {
      openPreview(generatedPreviewTab(activeSessionId, entry.path))
    } else if (entry.referenceId) {
      openPreview(referencePreviewTab(activeSessionId, entry.referenceId, entry.path, entry.name))
    }
  }

  function openChangedFile(file: ChangedFile): boolean {
    const tab = changedFilePreviewTab(file, {
      projectId: activeProject?.id ?? null,
      projectRoot: activeProject?.root,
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
  function changedFileMenu(file: ChangedFile): MenuItem[] {
    const tab = changedFilePreviewTab(file, {
      projectId: activeProject?.id ?? null,
      projectRoot: activeProject?.root,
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
  }
  const [fileTree, setFileTree] = useState<FileNode[]>([])
  // 会话生成目录（~/.nioma/sessions/<id>/generated）：与项目根不同源，但同样要能 @。
  const [generatedTree, setGeneratedTree] = useState<FileNode[]>([])
  // `at`/`end` bound the token being composed: resolving it as a selection
  // would paint a broken chip while the user is still typing the path.
  const [mention, setMention] = useState<{
    query: string
    index: number
    at: number
    end: number
  } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const compositionActiveRef = useRef(false)
  const compositionEndedAtRef = useRef<number | null>(null)
  const escapedTokenRef = useRef<string | null>(null)

  // 侧栏「引用到输入框」：追加 `@相对路径` 并聚焦。只有 Agent 模式（有绑定项目）才有意义，
  // Chat 模式不读文件，请求直接丢弃。
  const [referenceRequest, setReferenceRequest] = useAtom(composerReferenceAtom)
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
  useEffect(() => {
    if (!referenceRequest) return
    if (!mentionEnabled) {
      setReferenceRequest(null)
      return
    }

    const token = `${formatProjectMention(referenceRequest.path)} `
    const next = input === '' || input.endsWith(' ') ? `${input}${token}` : `${input} ${token}`
    updateInput(next)
    setReferenceRequest(null)

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      node.setSelectionRange(next.length, next.length)
    })
    // 只在请求变化时追加一次：input 变化不应重复触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceRequest, mentionEnabled])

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

  // Grow with the draft up to a ceiling, so long prompts stay readable
  // without letting the composer swallow the conversation.
  useEffect(() => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`
  }, [input])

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
  // 两个根各自成树：项目文件与会话生成文件在列表里分组展示，不混成一片。
  const projectForest = useMemo(
    () => buildMentionForest(flattenTree(fileTree, 'project').list),
    [fileTree],
  )
  const generatedForest = useMemo(
    () => buildMentionForest(flattenTree(generatedTree, 'generated').list),
    [generatedTree],
  )
  /** 用户手动展开过的目录（按 token）。弹层关闭后清空。 */
  const [mentionExpanded, setMentionExpanded] = useState<ReadonlySet<string>>(EMPTY_EXPANDED)
  useEffect(() => {
    if (!mention) setMentionExpanded(EMPTY_EXPANDED)
  }, [mention])

  const mentionQuery = mention?.query ?? null
  const { rows: mentionRowList, truncated: mentionTruncated } = useMemo(() => {
    if (mentionQuery === null) return { rows: [] as MentionRow[], truncated: false }
    const project = mentionRows(projectForest, {
      query: mentionQuery,
      expanded: mentionExpanded,
      limit: DEFAULT_MENTION_ROW_LIMIT,
    })
    const rest = DEFAULT_MENTION_ROW_LIMIT - project.rows.length
    const generated =
      rest > 0
        ? mentionRows(generatedForest, {
            query: mentionQuery,
            expanded: mentionExpanded,
            limit: rest,
          })
        : { rows: [] as MentionRow[], truncated: false }
    return {
      rows: [...project.rows, ...generated.rows],
      truncated: project.truncated || generated.truncated,
    }
  }, [mentionQuery, mentionExpanded, projectForest, generatedForest])
  // 收起目录后原来的高亮下标可能越界，落到最后一行上。
  const mentionActiveIndex = mention
    ? Math.min(mention.index, Math.max(0, mentionRowList.length - 1))
    : 0
  const { resolved: referenced } = useMemo(() => {
    if (!mention) return resolveMentions(input, byPath)
    const settled = `${input.slice(0, mention.at)}${input.slice(mention.end)}`
    return resolveMentions(settled, byPath)
  }, [input, mention, byPath])

  // 引用的标记字符保留原始字宽，镜像层在相同位置显示文件图标。
  const composerSpans = useMemo(
    () => [...inline, ...(mentionEnabled ? mentionSpans(input, byPath) : [])]
      .sort((a, b) => a.start - b.start),
    [inline, input, byPath, mentionEnabled],
  )
  const atomicSpans = composerSpans.filter(span =>
    (span.known || span.path.startsWith('「') || looksLikeStaleSelection(span.path)) &&
    !(mention && span.start === mention.at && span.end === mention.end),
  )
  // 异步上传的回调也须使用当前输入框的引用位置。
  const latestSpans = useRef(atomicSpans)
  latestSpans.current = atomicSpans

  // 预览图片绘制在原生选区上方，整枚标签选中时由镜像层统一绘制。
  const [selectedTag, setSelectedTag] = useState<number | null>(null)
  function alignSelection(node: HTMLTextAreaElement): void {
    if (compositionActiveRef.current) return
    const [start, end] = snapSelection(latestSpans.current, node.selectionStart, node.selectionEnd)
    const whole = start !== end && latestSpans.current.some(span => span.start === start && span.end === end)
    setSelectedTag(whole ? start : null)
    if (start !== node.selectionStart || end !== node.selectionEnd) {
      node.setSelectionRange(start, end, node.selectionDirection)
    }
  }

  // 在 Chromium 中通过编辑命令写入，让粘贴、拖入及选中引用与普通输入共用撤销栈。
  function replaceRange(node: HTMLTextAreaElement, start: number, end: number, value: string): boolean {
    if (!document.execCommand) return false
    node.focus()
    node.setSelectionRange(start, end)
    return document.execCommand('insertText', false, value)
  }

  const mirrorSegments = useMemo(() => {
    const spans = composerSpans
    if (spans.length === 0) return [{ text: input, kind: 'text' as const, dir: false, imageId: undefined, start: undefined }]

    const parts: Array<{ text: string; kind: 'text' | 'ref' | 'broken'; dir?: boolean; imageId?: string; start?: number }> = []
    let cursor = 0

    for (const span of spans) {
      // 正在输入的这个 token 不画：每敲一个字符都变药丸会很吵，选完自然出现。
      if (mention && span.start === mention.at && span.end === mention.end) continue
      if (span.start < cursor) continue
      if (span.start > cursor) parts.push({ text: input.slice(cursor, span.start), kind: 'text' })
      const kind = span.known ? 'ref' : span.path.startsWith('「') || looksLikeStaleSelection(span.path) ? 'broken' : 'text'
      const ref = inline.find(item => item.start === span.start)?.ref
      const dir = ref ? ref.dir : byPath.get(span.path)?.type === 'dir'
      const imageId = ref?.item?.kind === 'image' ? ref.item.id : undefined
      parts.push({ text: input.slice(span.start, span.end), kind, dir, imageId, start: span.start })
      cursor = span.end
    }

    if (cursor < input.length) parts.push({ text: input.slice(cursor), kind: 'text' })
    return parts
  }, [input, mention, composerSpans, inline, byPath])

  /** 镜像层不参与布局，靠 textarea 的滚动位置手动对齐。 */
  function syncMirrorScroll(node: HTMLTextAreaElement): void {
    const mirror = mirrorRef.current
    if (!mirror) return
    mirror.scrollTop = node.scrollTop
    mirror.scrollLeft = node.scrollLeft
  }

  function previewInlineImage(id: string | undefined): void {
    const index = pendingImages.findIndex(image => image.id === id)
    if (index >= 0) setGallery({ items: pendingImages, index })
  }

  /** Re-evaluate the mention popup from raw text + caret position. */
  function updateFromText(text: string, caret: number): void {
    updateInput(text)
    // `#专家` 与 `@` 文件引用共用输入框，但状态各自维护，互不接管。
    const expertQuery = mode === 'agent' ? activeExpertQuery(text, caret) : null
    setHashMention(expertQuery ? { query: expertQuery.query, at: expertQuery.at, index: 0 } : null)
    const query = activeMentionQuery(text, caret)
    if (query === null || !mentionEnabled) {
      setMention(null)
      escapedTokenRef.current = null
      return
    }
    // A token dismissed with Escape stays closed until its text changes.
    if (escapedTokenRef.current === query && query !== '') return
    const span = spanningMention(text, caret)
    if (!span) return
    setMention({ query, index: 0, at: span.at, end: caret })
  }

  /**
   * Insert one picked entry. `continue` seeds a fresh bare `@` after the
   * inserted path so several files can be attached without retyping; Enter and
   * clicks close the picker, Tab keeps it open for the next pick.
   */
  /** 选中一位专家：把 `#查询` 换成 `#名字 `，光标停在其后。 */
  function pickExpertHash(expert: { id: string; name: string }): void {
    if (!hashMention) return
    const node = textareaRef.current
    const value = node?.value ?? input
    const caret = node?.selectionStart ?? value.length
    const inserted = `#${expert.name} `
    const next = value.slice(0, hashMention.at) + inserted + value.slice(caret)
    const nextCaret = hashMention.at + inserted.length
    setHashMention(null)
    updateFromText(next, nextCaret)
    requestAnimationFrame(() => {
      node?.focus()
      node?.setSelectionRange(nextCaret, nextCaret)
    })
  }

  function selectMention(entry: FlatEntry, mode: MentionPickMode = 'close'): void {
    const element = textareaRef.current
    const caret = element?.selectionStart ?? input.length
    const span = spanningMention(input, caret)
    if (!span) return

    const at = span.at
    const head = `${input.slice(0, at)}${formatProjectMention(entry.token)} `
    const next = mode === 'continue' ? `${head}@${input.slice(caret)}` : `${head}${input.slice(caret)}`
    const nextCaret = head.length + (mode === 'continue' ? 1 : 0)
    if (!element || !replaceRange(element, at, caret, next.slice(at, nextCaret))) updateInput(next)
    setMention(
      mode === 'continue'
        ? { query: '', index: 0, at: next.length - 1, end: next.length }
        : null,
    )
    escapedTokenRef.current = null

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (node) {
        node.focus()
        node.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  /**
   * 展开/收起一个目录行。展开与选择是两件事：点行名是选择（目录也一样，
   * 引用目录会以目录树形式注入 prompt），只有点行首箭头才改变树的形态。
   */
  function toggleMentionRow(row: MentionRow): void {
    setMentionExpanded((current) => {
      const next = new Set(current)
      if (next.has(row.entry.token)) next.delete(row.entry.token)
      else next.add(row.entry.token)
      return next
    })
  }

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
    if (mode === 'chat') return { mode: 'off' }
    if (activeSession?.mode === mode && activeSession.mcp) return activeSession.mcp
    return draftMcp[mode] ?? defaultMcpChoiceFor(mode)
  }, [activeSession?.mcp, activeSession?.mode, draftMcp, mode])
  const [mcpSaving, setMcpSaving] = useState(false)

  /**
   * MCP switches belong to a session, so the picker writes through immediately
   * and the runtime picks it up on the next turn; before the first send there is
   * no session yet, so the choice is remembered as a draft and handed to
   * `session.create`.
   */
  async function changeMcp(next: McpSessionChoice): Promise<void> {
    if (mode === 'chat' || mcpSaving) return
    if (!activeSession || activeSession.mode !== mode) {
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
    if (mode !== 'agent') return []
    if (activeSession?.mode === 'agent') return activeSession.skillPins ?? []
    return draftSkillPins
  }, [activeSession?.skillPins, activeSession?.mode, draftSkillPins, mode])
  const [skillsSaving, setSkillsSaving] = useState(false)

  /** 技能指定属于会话：有会话就写穿（下一轮生效），首轮前暂存草稿随 create 落盘。 */
  async function changeSkillPins(next: string[]): Promise<void> {
    if (mode !== 'agent' || skillsSaving) return
    if (!activeSession || activeSession.mode !== 'agent') {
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

  const [reverting, setReverting] = useState<string | null>(null)
  const [revertConflict, setRevertConflict] = useState<{
    turnId: string
    path?: string
    plans: RevertFilePlan[]
  } | null>(null)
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
  const latestUsage = [...messages].reverse().find((message) => message.usage)?.usage
  // 右上角消息导航的显示条件：开关 + 消息数阈值，都在外观设置里配置。
  const messageNavEnabled = useAtomValue(messageNavEnabledAtom)
  const messageNavMinCount = clampMessageNavMinCount(useAtomValue(messageNavMinCountAtom))
  const scrollRef = useRef<HTMLDivElement>(null)
  const followOutputRef = useRef(true)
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
      }
    }, 80)
    return () => window.clearTimeout(timer)
  }, [focusTurn, activeSessionId, chat?.loaded, setFocusTurn, messages.length])

  // Load the MCP snapshot once; later changes arrive through the shared atom.
  useEffect(() => {
    void refreshMcp().catch(() => undefined)
  }, [refreshMcp])

  // 技能库快照同理：挂载时读一次，变更经共享 atom 到达。
  useEffect(() => {
    void refreshSkills().catch(() => undefined)
  }, [refreshSkills])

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

  function handleScroll(): void {
    const element = scrollRef.current
    if (!element) return
    const nearBottom = isNearBottom(element.scrollTop, element.scrollHeight, element.clientHeight)
    followOutputRef.current = nearBottom
    setShowJump(!nearBottom)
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
    restoredSessionRef.current = sessionId
    const remembered = scrollPositionFor(sessionId)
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
  }, [activeSessionId, chat?.loaded])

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
  function renderMessageActions(message: ChatMessage): React.JSX.Element {
    const busy = status === 'streaming'
    const canQuote = message.text.trim().length > 0
    const copyLabel =
      copied?.id === message.id
        ? copied.ok
          ? '已复制'
          : '复制失败'
        : '复制这条消息全文'

    return (
      <div className="message-actions">
        <Tooltip label={copyLabel}>
          <button
            type="button"
            className="ghost message-copy"
            disabled={message.status === 'streaming'}
            onClick={() => void copyMessage(message)}
            aria-label={copied?.id === message.id ? (copied.ok ? '已复制' : '复制失败') : '复制'}
          >
            {copied?.id === message.id ? (copied.ok ? <CheckIcon /> : <AlertIcon />) : <CopyIcon />}
          </button>
        </Tooltip>
        <Tooltip label={canQuote ? '引用这条消息到输入框' : '这条消息没有可引用的文字'}>
          <button
            type="button"
            className="ghost message-quote-action"
            disabled={message.status === 'streaming' || !canQuote}
            onClick={() => quoteMessage(message)}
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
                disabled={busy || forking !== null}
                onClick={() => void forkFrom(message)}
                aria-label="从这轮分叉"
              >
                <ForkIcon />
              </button>
            </Tooltip>
            <Tooltip label="重做这一轮 · 这轮及之后的对话移出当前分支，提问放回输入框">
              <button
                type="button"
                className="ghost message-rewind"
                disabled={busy || rewinding !== null}
                onClick={() => void rewindFrom(message)}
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
      writeDraft(composerDraftKey(created.id, created.mode), promptOfTurn(turnId))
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
    if (activeSessionId && (!activeSession || activeSession.mode === mode)) return activeSessionId
    const created = await createSession()
    return created?.id ?? null
  }

  function insertTokens(key: string, tokens: string[]): void {
    if (!tokens.length) return
    const current = store.get(draftsAtom)[key] ?? ''
    const node = textareaRef.current
    const active = node?.dataset.draftKey === key
    if (active) alignSelection(node)
    const caret = active ? node.selectionEnd : current.length
    const next = insertFiles(current, caret, tokens)
    if (!active || node.value !== current || !replaceRange(node, caret, caret, next.text.slice(caret, next.caret))) {
      writeDraft(key, next.text)
      if (active) queueMicrotask(() => node.setSelectionRange(next.caret, next.caret))
    }
    if (active) {
      setMention(null)
      setHashMention(null)
    }
  }

  function recordAttachments(sessionId: string, items: AttachmentInfo[], paths: string[] = [], dir = true, projectPaths: string[] = []): void {
    if (!items.length && !paths.length && !projectPaths.length) return
    const current = store.get(draftsAtom)[sessionId] ?? ''
    const refs = [...(store.get(inlineFilesAtom)[sessionId] ?? [])]
    const used = new Set(inlineSpans(current, refs).flatMap(span => span.ref?.item ? [span.ref.item.id] : []))
    const validPaths = projectPaths.filter(path => byPath.get(path)?.source === 'project')
    if (validPaths.length < projectPaths.length) {
      notify.warn({ title: '已跳过项目文件列表中无法定位的路径', description: projectPaths.filter(path => !validPaths.includes(path)).join('、') })
    }
    const tokens = new Set(validPaths.map(formatProjectMention))
    if (tokens.size) notify.info({ title: `已直接引用项目中的 ${tokens.size} 项，未复制到会话` })
    for (const value of [...paths, ...items]) {
      if (typeof value !== 'string') {
        used.add(value.id)
        if (used.size > MAX_RUN_ATTACHMENTS) {
          notify.warn({ title: `每轮最多发送 ${MAX_RUN_ATTACHMENTS} 个附件，多余文件已保留在「对话文件」中。` })
          break
        }
      }
      const ref = inlineFile(refs, value, dir)
      if (!refs.includes(ref)) refs.push(ref)
      tokens.add(ref.token)
    }
    store.set(inlineFilesAtom, previous => ({ ...previous, [sessionId]: refs }))
    insertTokens(sessionId, [...tokens])
  }

  useEffect(() => subscribeAttachmentsChanged(null, ({ sessionId, items, paths, removedPath, projectPaths }) => {
    if (removedPath) {
      store.set(inlineFilesAtom, previous => ({
        ...previous,
        [sessionId]: (previous[sessionId] ?? []).filter(ref =>
          ref.path !== removedPath && !ref.path?.startsWith(removedPath + '/')),
      }))
    }
    recordAttachments(sessionId, items ?? [], paths, true, projectPaths)
  }), [store, byPath])

  function dropPanelItem(): void {
    const drag = takePanelItem()
    if (!drag || childLocked || compacting) return
    if (drag.kind === 'project' ? drag.projectId !== activeProjectId : drag.sessionId !== draftSessionId) return
    const alreadyUsed = drag.kind === 'attachment'
      ? inline.some(span => span.ref?.item?.id === drag.item.id)
      : drag.kind === 'reference'
        ? inline.some(span => span.ref?.path === drag.path)
        : composerSpans.some(span => span.path === (drag.kind === 'generated' ? 'gen:' + drag.path : drag.path))
    if (alreadyUsed) notify.info({ title: '已在当前位置再次引用，未重复添加文件' })
    if (drag.kind === 'attachment') {
      recordAttachments(draftKey, [drag.item])
    } else if (mode !== 'agent') {
      notify.warn({ title: '请在 Agent 模式下引用路径' })
    } else if (drag.kind === 'reference') {
      recordAttachments(draftKey, [], [drag.path], drag.isDir)
    } else {
      const path = drag.kind === 'generated' ? 'gen:' + drag.path : drag.path
      insertTokens(draftKey, [formatProjectMention(path)])
    }
  }

  async function pickAttachments(): Promise<void> {
    if (attachmentBusy || status === 'streaming' || compacting) return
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

  async function pasteTextAttachment(text: string): Promise<void> {
    if (attachmentBusy || status === 'streaming' || compacting) return
    setAttachmentBusy(true)
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      const attachment = await window.nioma.attachments.createText(sessionId, text)
      notifyAttachmentsChanged(sessionId, [attachment])
    } catch (cause) {
      notify.error({ title: cause instanceof Error ? cause.message : '保存粘贴文本失败', durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function importFiles(transfer: DataTransfer, origin: 'drop' | 'paste'): Promise<void> {
    if (attachmentBusy || status === 'streaming' || compacting || !transfer.files.length) return
    const incoming = splitTransferFiles(transfer)
    const projectPaths = new Set<string>()
    const outside = (file: File) => {
      if (!mentionEnabled || !activeProject) return true
      const path = projectDropPath(window.nioma.files.getPathForFile?.(file), activeProject.root)
      if (path === null) return true
      if (path) projectPaths.add(path)
      else notify.info({ title: '当前项目根目录无需重复添加' })
      return false
    }
    const files = incoming.files.filter(outside)
    const directories = incoming.directories.filter(outside)
    if (!files.length && !directories.length) {
      recordAttachments(draftKey, [], [], true, [...projectPaths])
      return
    }
    setAttachmentBusy(true)
    const created: AttachmentInfo[] = []
    const importedPaths: string[] = []
    const skipped: string[] = []
    const failed: string[] = []
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      let reused = 0
      const known = new Set(files.length ? (await window.nioma.attachments.list(sessionId)).map(item => item.id) : [])
      if (directories.length && mode !== 'agent') {
        notify.warn({ title: '已跳过文件夹，请在 Agent 模式下引用文件夹' })
      } else if (directories.length) {
        try {
          const paths = directories.map((file) => window.nioma.files.getPathForFile(file))
          const before = await window.nioma.references.list(sessionId)
          const next = await window.nioma.references.addPaths(sessionId, paths)
          reused += Math.max(0, paths.length - (next.length - before.length))
          importedPaths.push(...paths)
        } catch (cause) {
          notify.error({ title: '引用文件夹失败', description: formatIpcError(cause), durationMs: 6000 })
        }
      }
      // Sequential writes keep attachments.json read-modify-write atomic at
      // the service level; parallel IPC calls could otherwise lose metadata.
      for (const file of files) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          skipped.push(file.name || '未命名文件')
          continue
        }
        try {
          const data = await readFileAsBase64(file)
          const isImage = (file.type || '').startsWith('image/')
          const attachments = window.nioma.attachments
          const name = file.name || (isImage ? 'pasted-image' : 'dropped-file')
          created.push(
            origin === 'paste' && isImage
              ? await attachments.createImage(sessionId, data, name, file.type || undefined)
              : await attachments.createFile(sessionId, data, name, file.type || undefined),
          )
        } catch (cause) {
          failed.push(formatIpcError(cause))
        }
      }
      for (const item of created) {
        if (known.has(item.id)) reused++
        known.add(item.id)
      }
      if (reused) notify.info({ title: `已复用会话中的 ${reused} 项` })
      notifyAttachmentsChanged(sessionId, created, importedPaths, { projectPaths: [...projectPaths] })
      if (skipped.length > 0) {
        notify.warn({ title: `已跳过超过 20MB 的文件：${skipped.join('、')}` })
      }
      if (failed.length) {
        notify.error({ title: '部分附件添加失败', description: failed.join('；'), durationMs: 6000 })
      }
    } catch (cause) {
      notify.error({ title: cause instanceof Error ? cause.message : '添加附件失败', durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  const [verification, setVerification] = useAtom(verificationAtom)
  const project = mode === 'agent' && !activeSession?.childWriteScope &&
    (!activeSession || activeSession.projectId === activeProject?.id) ? activeProject : null
  const checks = project ? verification[project.id] ?? [] : []
  const running = status === 'streaming' || status === 'running'
  const plain = !inline.length && !pickedDrafts.length && !quoteDrafts.length && !referenced.length
  const [steering, setSteering] = useState(false)
  const queueState = useTurnQueue(draftKey, status,
    !!draftSessionId && !childLocked && !attachmentBusy && !compacting,
    async text => !!(await sendText(text, [], [], [], undefined, [])))
  async function steer() {
    const run = messages.at(-1)?.turnId
    if (!draftSessionId || !run || steering || !plain || !input.trim()) return
    setSteering(true)
    writeDraft(draftKey, '')
    try {
      await window.nioma.agent.steer(draftSessionId, run, input.trim())
      notify.success({ title: '已向本轮追加指令' })
    } catch (error) {
      mergeDraft({ key: draftKey, value: input })
      notify.error({ title: '追加失败', description: formatIpcError(error) })
    } finally {
      setSteering(false)
    }
  }

  async function send(): Promise<void> {
    // Enter 走的是这条路径，不经过按钮的 disabled：同一个守卫要在这里也生效。
    if (childLocked) return
    // A seeded-but-unfinished `@` from Tab-continue must never reach the model.
    const text = stripDanglingMention(input).trim()
    // 只点选了元素或只划了引用、没打字也应该能发：用户的意思是「就这些内容」。
    if ((!text && pickedDrafts.length === 0 && quoteDrafts.length === 0) || attachmentBusy || compacting) return
    if (running) {
      if (!draftSessionId || !plain || !text) {
        notify.error({ title: '排队仅支持纯文本，请先移除附件和引用' })
        return
      }
      queueState.push(text)
      updateInput('')
      setMention(null)
      return
    }
    if (inline.some(span => !span.known)) {
      notify.warn({ title: '有引用已失效，请从文件面板重新拖入或移除该引用' })
      return
    }
    const references = referenced.map((entry) => entry.token)
    setMention(null)
    escapedTokenRef.current = null
    // 不在发送前清空草稿：会话创建成功后再切到会话桶并清空，失败时正文仍在；
    // 发送被拒时由 sendText 合并恢复，避免用户等待期间新写的内容被覆盖。
    await sendText(text, references, pendingAttachments, undefined, draftKey)
  }

  /**
   * 发送文本。`onlyDrafts` 用于单独发送某一条草稿：只带指定元素与批注，
   * 发送成功后也只从草稿列表里移除这几条，其余保留继续编辑。
   */
  async function sendText(
    text: string,
    referencedPaths: string[] = [],
    attachments: AttachmentInfo[] = [],
    onlyDrafts?: PickedElementDraft[],
    originDraftKey?: string,
    /** 重试历史轮次时带上当时引用的原文；缺省用当前输入区的引用草稿。 */
    quotesOverride?: SelectionQuote[],
  ): Promise<boolean | void> {
    const drafts = onlyDrafts ?? pickedDrafts
    const quotesForTurn: SelectionQuote[] = quotesOverride ?? quoteDraftsPayload(quoteDrafts)
    if ((!text && drafts.length === 0 && quotesForTurn.length === 0) || status === 'streaming' || compacting || sendingRef.current || attachmentBusy) return

    const sessionId = await ensureSession()
    // 首次建会话失败：草稿还在原桶里（没有提前清空），直接返回。
    if (!sessionId) return

    const targetDraftKey = composerDraftKey(sessionId, mode)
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
    await sendText(
      userMessage.text,
      resolved.map((entry) => entry.token),
      userMessage.attachments ?? [],
      undefined,
      undefined,
      userMessage.quotes,
    )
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

  return (
    <section
      className="chat"
      data-state={messages
        .map((message) => `${message.role}:${message.text.length}:${message.status ?? 'none'}`)
        .join(',')}
    >
      <header className="chat-header">
        <div className="chat-heading">
          <h1>对话</h1>
          <p className="muted">
            {channels === null
              ? '正在加载模型渠道…'
              : selectedChannel
                ? mode === 'agent'
                  ? '文件与命令工具已启用'
                  : '纯对话，不执行文件与命令'
                : activeSession?.channelId
                  ? '原模型渠道已不可用，请在输入框左侧重新选择'
                  : '尚未配置模型渠道'}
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
            <button
              type="button"
              className="ghost"
              onClick={() => setSearchOpen(true)}
              aria-label="搜索对话"
            >
              搜索
            </button>
          </Tooltip>
          <Tooltip label="把当前对话导出为 Markdown（本地生成，不上传）">
            <button
              type="button"
              className="ghost"
              disabled={!activeSessionId}
              onClick={() => void exportSession('markdown')}
            >
              导出
            </button>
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
            <ChatWelcome key={mode} mode={mode} hasProject={!!activeProject} />
          )
        ) : (
          messages.map((message) => (
            <article
              key={message.id}
              className={`message ${message.role}`}
              data-message-id={message.id}
              data-message-role={message.role}
              {...(message.turnId ? { 'data-turn-id': message.turnId } : {})}
              {...(message.turnId && turnNumbers.get(message.turnId) !== undefined
                ? { 'data-turn-number': turnNumbers.get(message.turnId) }
                : {})}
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
                    toolSteps={message.status === 'streaming' ? toolSteps : (message.steps ?? EMPTY_STEPS)}
                    streaming={message.status === 'streaming'}
                    busy={thinkingBusyId === message.id}
                    onLoad={(item) => void loadThinking(item)}
                    sessionId={activeSessionId ?? undefined}
                    onOpenFile={openGeneratedFile}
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
                      <Markdown text={message.text} />
                    ) : message.status === 'streaming' ? (
                      // With a reasoning block already visible, "思考中…" would say
                      // the same thing twice.
                      message.thinking ? (
                        ''
                      ) : consulting ? (
                        // 咨询跑在主 run 之前：这时模型还没开始答，写「思考中」
                        // 会让人以为它在回答；写清在等谁，等待就有了确切原因。
                        `正在征求 ${consulting.expertName} 的意见…`
                      ) : (
                        '思考中…'
                      )
                    ) : (
                      ''
                    )
                  ) : message.text || message.attachments?.length ? (
                    <MessageFiles text={message.text} attachments={message.attachments}
                      sessionId={activeSessionId ?? ''} projectId={activeProject?.id} byPath={byPath} external={external}
                      onOpen={openMessageFile} onPreview={setGallery} />
                  ) : (message.pickedElements?.length ?? 0) > 0 ? (
                    // 只选了元素没打字：气泡里给一句说明，别留一片空白。
                    <span className="message-text-muted">看这个元素</span>
                  ) : (message.quotes?.length ?? 0) > 0 ? (
                    <span className="message-text-muted">关于引用的内容</span>
                  ) : null}
                </div>
                {/* 用户消息里的点选元素：历史记录必须能回答「当时指的是哪个元素」，
                    否则回头看只剩一句「这是啥」。 */}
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
                  disabled={status === 'streaming'}
                  onRevert={(turnId, path) => void revert(turnId, path)}
                  onRevertTurn={(turnId) => void revertTurn(turnId)}
                  rootPath={activeProject?.root}
                  onOpenFile={openChangedFile}
                  onFileMenu={changedFileMenu}
                />
                <TurnDeliverables deliverables={message.deliverables} changes={message.changes ?? []} />
                <TurnInteractions interactions={message.interactions} />
                <div className="message-foot">
                  {/* 每轮标注自己用的模型：会话可以中途换模型，标题区只写一个
                      “当前模型”会跟历史里其它轮次对不上。 */}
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
                            disabled={status === 'streaming'}
                            onClick={() => void retry(message.id)}
                          >
                            重试
                          </button>
                        </Tooltip>
                      ) : null}
                    </div>
                  ) : null}
                  {message.role === 'assistant' && message.status === 'streaming' && message.startedAt ? (
                    <TurnClock startedAt={message.startedAt} tick={elapsedSeconds} />
                  ) : null}
                  {message.role === 'assistant' &&
                  message.status !== 'streaming' &&
                  typeof message.durationMs === 'number' ? (
                    <span className="message-meta">
                      耗时 {formatDurationMs(message.durationMs)}
                      {message.startedAt !== undefined ? (
                        <span className="message-meta-clock">{formatClockTime(message.startedAt)}</span>
                      ) : null}
                    </span>
                  ) : null}
                  {renderMessageActions(message)}
                </div>
              </div>
            </article>
          ))
        )}
        </div>

        {showJump ? (
          <button type="button" className="jump-latest" onClick={scrollToLatest}>
            ↓ 回到最新
          </button>
        ) : null}
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <SessionTaskPanel
        sessionId={draftSessionId}
        busy={status === 'running' || status === 'streaming'}
      />

      <div className="composer">
        <div
          className={`composer-card${dragging ? ' drop-active' : ''}`}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files') && !event.dataTransfer.types.includes(PANEL_TYPE)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            if (!dragging) setDragging(true)
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget
            if (next instanceof Node && event.currentTarget.contains(next)) return
            setDragging(false)
          }}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            if (event.dataTransfer.types.includes(PANEL_TYPE)) dropPanelItem()
            else void importFiles(event.dataTransfer, 'drop')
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
                    void sendText(text, [], [], [draft])
                  }}
                />
              ))}
              {attachmentBusy ? <span className="attachment-busy">正在保存附件…</span> : null}
            </div>
          ) : null}

          {hashMention && hashRows.length > 0 ? (
            <div className="mention-pop expert-mention-pop" role="listbox" aria-label="引用专家">
              {hashRows.map((expert, index) => (
                <button
                  key={expert.id}
                  type="button"
                  role="option"
                  aria-selected={index === Math.min(hashMention.index, hashRows.length - 1)}
                  className={`expert-mention-row${
                    index === Math.min(hashMention.index, hashRows.length - 1) ? ' is-active' : ''
                  }`}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    pickExpertHash(expert)
                  }}
                >
                  <span className="expert-mention-name">#{expert.name}</span>
                  <span className="expert-mention-tag">只读</span>
                </button>
              ))}
            </div>
          ) : null}

          {mention ? (
            <MentionPicker
              query={mention.query}
              rows={mentionRowList}
              activeIndex={mentionActiveIndex}
              truncated={mentionTruncated}
              onPick={selectMention}
              onToggle={toggleMentionRow}
              onHover={(index) =>
                setMention((current) => (current ? { ...current, index } : current))
              }
              onEscape={() => {
                escapedTokenRef.current = mention.query
                setMention(null)
                updateInput(stripDanglingMention(input))
              }}
            />
          ) : null}

          <div className="composer-input">
            {composerSpans.length > 0 ? (
              <div className="composer-mirror" ref={mirrorRef} aria-hidden="true">
                {mirrorSegments.map((part, index) =>
                  part.kind === 'text' ? (
                    <span key={index}>{part.text}</span>
                  ) : (
                    <span
                      key={index}
                      data-image-id={part.imageId}
                      data-selected={part.start === selectedTag || undefined}
                      onMouseDown={part.imageId ? event => event.preventDefault() : undefined}
                      onClick={part.imageId ? () => previewInlineImage(part.imageId) : undefined}
                      className={part.kind === 'broken' ? 'mention-pill is-broken' : /^@[「【]/.test(part.text) ? 'mention-pill is-quoted' : 'mention-pill is-plain'}
                    >
                      {part.kind === 'broken' ? part.text : <InlineFileLabel text={part.text} dir={part.dir} preview={!!part.imageId} />}
                    </span>
                  ),
                )}
                {'\n'}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              data-composer-input="true"
              data-draft-key={draftKey}
              spellCheck={false}
              onSelect={event => alignSelection(event.currentTarget)}
              onBeforeInput={event => alignSelection(event.currentTarget)}
              value={input}
              disabled={compacting}
              onChange={(event) => updateFromText(event.target.value, event.target.selectionStart ?? 0)}
              onScroll={(event) => syncMirrorScroll(event.currentTarget)}
              onCompositionStart={event => {
                alignSelection(event.currentTarget)
                compositionActiveRef.current = true
                compositionEndedAtRef.current = null
              }}
              onCompositionEnd={() => {
                compositionActiveRef.current = false
                compositionEndedAtRef.current = performance.now()
              }}
              onKeyDown={(event) => {
                if (!event.nativeEvent.isComposing) alignSelection(event.currentTarget)
                if (
                  event.key === 'Enter' &&
                  isImeConfirmationKey({
                    isComposing: event.nativeEvent.isComposing,
                    keyCode: event.nativeEvent.keyCode,
                    compositionActive: compositionActiveRef.current,
                    compositionEndedAt: compositionEndedAtRef.current,
                    now: performance.now(),
                  })
                )
                  return

                if (hashMention && hashRows.length > 0) {
                  const count = hashRows.length
                  const index = Math.min(hashMention.index, count - 1)
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    setHashMention({ ...hashMention, index: (index + 1) % count })
                    return
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault()
                    setHashMention({ ...hashMention, index: (index - 1 + count) % count })
                    return
                  }
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    pickExpertHash(hashRows[index] ?? hashRows[0]!)
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setHashMention(null)
                    return
                  }
                }

                if (mention && mentionRowList.length > 0) {
                  const count = mentionRowList.length
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    setMention({ ...mention, index: (mentionActiveIndex + 1) % count })
                    return
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault()
                    setMention({
                      ...mention,
                      index: (mentionActiveIndex - 1 + count) % count,
                    })
                    return
                  }
                  if (event.key === 'ArrowRight') {
                    const row = mentionRowList[mentionActiveIndex]
                    if (!row || row.entry.type !== 'dir') return
                    event.preventDefault()
                    if (!row.expanded) {
                      toggleMentionRow(row)
                      return
                    }
                    // 已经展开：→ 落到第一行子项。
                    const childIndex = childRowIndex(mentionRowList, mentionActiveIndex)
                    if (childIndex >= 0) setMention({ ...mention, index: childIndex })
                    return
                  }
                  if (event.key === 'ArrowLeft') {
                    const row = mentionRowList[mentionActiveIndex]
                    event.preventDefault()
                    if (row && row.entry.type === 'dir' && row.expanded) {
                      toggleMentionRow(row)
                      return
                    }
                    // 收起态或已是文件：回到上一层目录行。
                    const parent = parentRowIndex(mentionRowList, mentionActiveIndex)
                    if (parent >= 0) setMention({ ...mention, index: parent })
                    return
                  }
                  if (event.key === 'Enter' || event.key === 'Tab') {
                    const picked = mentionRowList[mentionActiveIndex]
                    if (!picked) return
                    event.preventDefault()
                    selectMention(picked.entry, event.key === 'Tab' ? 'continue' : 'close')
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    escapedTokenRef.current = mention.query
                    setMention(null)
                    updateInput(stripDanglingMention(input))
                    return
                  }
                }

                if (!event.nativeEvent.isComposing && (event.key === 'Backspace' || event.key === 'Delete')) {
                  const node = event.currentTarget
                  const caret = node.selectionStart
                  const index = event.key === 'Backspace' ? caret - 1 : caret
                  const span = atomicSpans.find(item => item.start <= index && index < item.end)
                  if (span && node.selectionEnd === caret) {
                    event.preventDefault()
                    node.setSelectionRange(span.start, span.end)
                    setSelectedTag(span.start)
                    return
                  }
                }
                // 药丸是一个整体：在它内部或末尾按方向键直接跳出边界，
                // 不要让光标一个字符一个字符地爬过 `HelloWorld.vue`。
                if (
                  (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
                  !event.shiftKey &&
                  !event.metaKey &&
                  !event.altKey &&
                  !event.ctrlKey
                ) {
                  const element = event.currentTarget
                  const caret = element.selectionStart ?? 0
                  // 有选区时保留原生行为：先把选区塌陷，再决定要不要跳。
                  if (caret === (element.selectionEnd ?? caret)) {
                    const step = mentionCaretStep(
                      composerSpans,
                      caret,
                      event.key === 'ArrowLeft' ? -1 : 1,
                    )
                    if (step !== null) {
                      event.preventDefault()
                      element.setSelectionRange(step, step)
                      return
                    }
                  }
                }

                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  send()
                }
              }}
              onFocus={event => alignSelection(event.currentTarget)}
              onBlur={() => {
                setSelectedTag(null)
                setMention(null)
              }}
              onPaste={(event) => {
                alignSelection(event.currentTarget)
                if (event.clipboardData.files.length > 0) {
                  event.preventDefault()
                  void importFiles(event.clipboardData, 'paste')
                  return
                }
                const text = event.clipboardData.getData('text/plain')
                if (shouldCreateTextAttachment(text)) {
                  event.preventDefault()
                  void pasteTextAttachment(text)
                }
              }}
              onClick={event => {
                const node = event.currentTarget
                alignSelection(node)
                if (node.selectionStart !== node.selectionEnd) return
                if (!atomicSpans.some(span => span.end === node.selectionStart)) updateFromText(input, node.selectionStart)
              }}
              placeholder={
                compacting
                  ? '正在压缩上下文，完成后可继续输入'
                  : mode === 'agent'
                    ? mentionEnabled
                      ? '输入任务，@ 引用项目文件，# 引用专家'
                      : '输入任务，# 引用专家'
                    : '输入任务'
              }
              rows={1}
            />
          </div>

          {!childLocked && <TurnActions key={draftKey} state={queueState} busy={running && !!draftSessionId}
            canSend={plain && !!input.trim() && !steering && !compacting && !attachmentBusy}
            onQueue={() => void send()} onSteer={() => void steer()}
            project={project?.name} checks={checks}
            save={commands => {
              if (project) setVerification(prev => ({ ...prev, [project.id]: commands }))
            }} />}

          <ComposerToolbar
            status={status}
            consulting={chat?.consulting ?? null}
            compacting={compacting}
            attachmentBusy={attachmentBusy}
            toolSteps={toolSteps}
            canSend={
              !childLocked &&
              (input.trim().length > 0 || pickedDrafts.length > 0 || quoteDrafts.length > 0)
            }
            showExpert={mode === 'agent'}
            experts={expertOptions}
            expertId={sessionExpertId}
            onSelectExpert={(expertId) => void selectSessionExpert(expertId)}
            modelReady={Boolean(selectedChannel)}
            showMcp={mode === 'agent'}
            mcpBusy={mcpSaving}
            channels={channels}
            selectedChannelId={selectedChannel?.id ?? null}
            selectedModelId={selectedModelId || null}
            channelSaving={channelSaving}
            mcpServers={mcpServers}
            mcpChoice={mcpChoice}
            showSkills={mode === 'agent'}
            skills={skills}
            skillPins={skillPins}
            skillsBusy={skillsSaving}
            onSelectSkillPins={(next) => void changeSkillPins(next)}
            sessionId={activeSessionId}
            showAutoMode={mode === 'agent' && Boolean(activeSessionId) && !childLocked}
            autoMode={autoMode}
            autoModeBusy={autoModeBusy}
            onToggleAutoMode={() => void toggleAutoMode()}
            context={chat?.context}
            usage={latestUsage}
            contextNotice={chat?.contextNotice ?? ''}
            contextError={chat?.contextError ?? ''}
            lastCompaction={chat?.lastCompaction}
            canCompact={Boolean(activeSessionId) && messages.length > 0}
            onPickAttachments={() => void pickAttachments()}
            onSend={() => void send()}
            onStop={() => void stop()}
            onSelectMcp={(next) => void changeMcp(next)}
            onSelectModel={(channelId, modelId) => void changeChannel(channelId, modelId)}
          />

          {childLocked ? (
            <p className="composer-lock-hint">
              执行子会话不接受追加指令：计划一经确认，任务边界与授权就固定了。需要调整请在需求分析里修改计划并重新确认，或重试该任务。
            </p>
          ) : null}
          {dragging ? <p className="composer-drop-hint">{mode === 'agent' ? '松开以添加文件或引用文件夹' : '松开以添加文件'}</p> : null}
        </div>
      </div>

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
    </section>
  )
}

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

function InlineFileLabel({ text, dir, preview }: { text: string; dir?: boolean; preview: boolean }): React.JSX.Element {
  const quoted = /^@[「【]/.test(text)
  const name = quoted ? text.slice(2, -1) : text.slice(1)
  return (
    <>
      <span className="mention-symbol">
        {text.slice(0, quoted ? 2 : 1)}
        <FileIcon name={name.replace(/ · [0-9]+$/, '')} isDir={!!dir} />
      </span>
      <span className="mention-filename">{name}</span>
      {quoted && <span className="mention-symbol mention-preview">{text.slice(-1)}{preview && <SearchIcon />}</span>}
    </>
  )
}
