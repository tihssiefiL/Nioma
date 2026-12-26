import { draftFileRefs, type InlineFile } from '../lib/composer-files'
import { dropTurnQueueAtom } from './turn-queues'
import { atom } from 'jotai'
import { activeSessionIdAtom } from './session-atoms'
import { atomWithStorage } from 'jotai/utils'
import { DEFAULT_LINK_OPEN_MODE, DEFAULT_NOTIFY_DURATION_MS, DEFAULT_QUIT_HOLD_MS, DEFAULT_UI_SCALE, isGitChangeView, isLinkOpenMode, isNotificationPlacement, isNotifyDurationMs, isSidePanelTab } from '@nioma/protocol'
import type {
  GitChangeView,
  LinkOpenMode,
  NotificationPlacement,
  PickedElement,
  PageViewState,
  QuitMode,
  SidePanelTab,
  ThemeMode,
  UiBootstrap,
} from '@nioma/protocol'
import { initialDrafts, persistDraft } from '../lib/composer-drafts'
import { forgetScrollPosition } from '../lib/session-scroll'

/**
 * 界面缩放百分比（100 = 原始大小）。
 *
 * 真正的缩放由主进程写进 webContents 的 zoomFactor，这里只保存显示值：
 * 设置页要显示当前比例，菜单栏改了也要能把新值推回来。
 */
export const uiScaleAtom = atom<number>(preloadedPrefs()?.scale ?? DEFAULT_UI_SCALE)

/** Right side panel: active tab (agent mode only). */
export type { SidePanelTab } from '@nioma/protocol'

/**
 * 右侧栏当前标签。
 *
 * 走 ui.json 而不是 localStorage：preload 首帧就把值带给渲染层，重启后不会
 * 先画一帧「文件」再跳；localStorage 的落盘时机也不受控。旧版本存在
 * `nioma.sidePanelTab` 里的值只用作一次性迁移，读过一次之后就由 ui.json 接管。
 */
export const sidePanelTabAtom = atom<SidePanelTab>(initialSidePanelTab())

function initialSidePanelTab(): SidePanelTab {
  const restored = preloadedPrefs()?.sidePanelTab
  if (isSidePanelTab(restored)) return restored
  try {
    const legacy = globalThis.localStorage?.getItem('nioma.sidePanelTab')
    if (isSidePanelTab(legacy)) return legacy
  } catch {
    /* 隐私模式或没有 DOM 时忽略：回落到默认标签。 */
  }
  return 'files'
}

/**
 * 右侧栏是否收起。
 *
 * 同样走 ui.json：收起状态直接影响首帧布局，localStorage 晚一帧会把对话区
 * 先铺满再缩回去。旧版本存在 `nioma.sidePanelCollapsed` 的值作为一次性迁移。
 */
export const savedSidePanelCollapsedAtom = atom(initialSidePanelCollapsed())

// 窗口放大界面后可能连三栏的最小宽度都放不下。窄屏的开合独立于桌面偏好。
const compactPanelQuery = typeof window === 'undefined' ? undefined : window.matchMedia?.('(width < 816px)')
export const compactPanelAtom = atom(compactPanelQuery?.matches ?? false)
compactPanelAtom.onMount = (set) => {
  if (!compactPanelQuery) return
  const update = () => set(compactPanelQuery.matches)
  update()
  compactPanelQuery.addEventListener('change', update)
  return () => compactPanelQuery.removeEventListener('change', update)
}
const compactCollapsedAtom = atom(true)
export const sidePanelCollapsedAtom = atom(
  (get) => get(get(compactPanelAtom) ? compactCollapsedAtom : savedSidePanelCollapsedAtom),
  (get, set, collapsed: boolean) => set(get(compactPanelAtom) ? compactCollapsedAtom : savedSidePanelCollapsedAtom, collapsed),
)

function initialSidePanelCollapsed(): boolean {
  const restored = preloadedPrefs()?.sidePanelCollapsed
  if (typeof restored === 'boolean') return restored
  try {
    const legacy = globalThis.localStorage?.getItem('nioma.sidePanelCollapsed')
    if (legacy === 'true') return true
    if (legacy === 'false') return false
  } catch {
    /* 隐私模式或没有 DOM 时忽略：回落到展开。 */
  }
  return false
}

// 从会话跳转时只筛选文件，永远不据此自动暂存。
export const gitReviewFilterAtom = atom<{
  projectId: string
  sessionId: string
  label: string
  paths: Set<string>
} | null>(null)

/** 文件面板的来源视图：项目文件或对话文件，同一时间只显示一块。 */
export type FilesSourceView = 'project' | 'conversation'

function isFilesSourceView(value: unknown): value is FilesSourceView {
  return value === 'project' || value === 'conversation'
}

/** 文件面板来源切换：纯显示偏好，走 localStorage，重启后保持。 */
export const filesSourceViewAtom = atomWithStorage<FilesSourceView>(
  'nioma.filesSourceView',
  'project',
)

/** 存储里的值可能来自旧版本或被改坏：不合法就回落到项目文件，别让面板空白。 */
export function clampFilesSourceView(value: unknown): FilesSourceView {
  return isFilesSourceView(value) ? value : 'project'
}

/** Git 改动列表的显示方式：平铺列表或按目录树。 */
export const gitChangeViewAtom = atom<GitChangeView>(initialGitChangeView())

/**
 * Markdown 链接的默认打开方式：Nioma 内置浏览器（默认）或系统默认浏览器。
 *
 * 只是渲染层的交互偏好，主进程不需要知道；走 localStorage 与消息导航等显示偏好一致。
 * 存储值被改坏时回落到出厂默认（Nioma 浏览器）。
 */
const rawLinkOpenModeAtom = atomWithStorage<string>('nioma.linkOpenMode', DEFAULT_LINK_OPEN_MODE)

export const linkOpenModeAtom = atom(
  (get) => clampLinkOpenMode(get(rawLinkOpenModeAtom)),
  (_get, set, next: LinkOpenMode) => set(rawLinkOpenModeAtom, next),
)

export function clampLinkOpenMode(value: unknown): LinkOpenMode {
  return isLinkOpenMode(value) ? value : DEFAULT_LINK_OPEN_MODE
}

/** 角落通知的展示位置：设置里可配，重启后保持；存储值被改坏时回落右下角。 */
export const notifyPlacementAtom = atom<NotificationPlacement>(
  clampNotifyPlacement(preloadedNotifyPlacement()),
)

function preloadedNotifyPlacement(): unknown {
  const stored = preloadedPrefs()?.notifyPlacement
  if (isNotificationPlacement(stored)) return stored
  try {
    const legacy = globalThis.localStorage?.getItem('nioma.notifyPlacement')
    if (legacy) return JSON.parse(legacy)
  } catch { /* 改坏的 localStorage 同样走默认值。 */ }
  return undefined
}

function clampNotifyPlacement(value: unknown): NotificationPlacement {
  return isNotificationPlacement(value) ? value : 'bottom-right'
}

/** 通知默认展示时长：设置里可配，未显式指定 durationMs 的通知按它自动关闭。 */
export const notifyDurationMsAtom = atom<number>(
  clampNotifyDuration(preloadedPrefs()?.notifyDurationMs),
)

function clampNotifyDuration(value: unknown): number {
  return isNotifyDurationMs(value) ? value : DEFAULT_NOTIFY_DURATION_MS
}

/** Git 改动审阅的左右对比开关：切换文件、重启后保持。 */
export const gitDiffSplitAtom = atomWithStorage<boolean>('nioma.gitDiffSplit', false)

function initialGitChangeView(): GitChangeView {
  const restored = preloadedPrefs()?.gitChangeView
  if (isGitChangeView(restored)) return restored
  try {
    const legacy = globalThis.localStorage?.getItem('nioma.gitChangeView')
    if (legacy === 'tree' || legacy === 'list') return legacy
  } catch {
    /* 隐私模式或没有 DOM 时忽略：回落到展平列表。 */
  }
  return 'list'
}

/**
 * 对话右上角的消息导航。
 *
 * 短对话里导航比内容还长，所以默认要超过 10 条消息才出现；阈值可在外观设置里改。
 * 开关与阈值都只是本地显示偏好，不需要经过主进程，atomWithStorage 足够。
 */
export const messageNavEnabledAtom = atomWithStorage<boolean>('nioma.messageNavEnabled', true)

/** 消息数超过它才出现导航（首帧由默认值兜底，不合法值不影响渲染）。 */
export const DEFAULT_MESSAGE_NAV_MIN_COUNT = 10

/** 阈值上限：再大的对话已经很难靠列表找，改由搜索承担。 */
export const MAX_MESSAGE_NAV_MIN_COUNT = 200

export const messageNavMinCountAtom = atomWithStorage<number>(
  'nioma.messageNavMinCount',
  DEFAULT_MESSAGE_NAV_MIN_COUNT,
)

/** 存进 localStorage 的值可能来自旧版本或被改坏：夹到合法区间，别让导航默默消失。 */
export function clampMessageNavMinCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MESSAGE_NAV_MIN_COUNT
  return Math.min(Math.max(Math.round(value), 0), MAX_MESSAGE_NAV_MIN_COUNT)
}

/** 右侧栏默认宽度（px）；也是双击分隔条时的复位值。 */
export const DEFAULT_SIDE_PANEL_WIDTH = 360
/** 再窄就放不下文件树与预览标签条。 */
export const MIN_SIDE_PANEL_WIDTH = 280
/** 侧栏上限，避免它把对话区挤没。 */
export const MAX_SIDE_PANEL_WIDTH = 720
/**
 * 拖拽时为对话区保留的最小宽度。
 *
 * 右侧栏的夹取会扣掉左侧栏已占的宽度，所以这个值不能定得太宽：360(默认侧栏)
 * + 220(默认列表) + 380 = 960，普通窗口下两边都能保持用户设定。
 */
export const MIN_CHAT_WIDTH = 380

/** 首帧之前由 preload 解析好的界面偏好；测试环境（无 window）下为 undefined。 */
function preloadedPrefs(): UiBootstrap | undefined {
  if (typeof window === 'undefined') return undefined
  return window.nioma?.ui?.bootstrap?.()
}

const prefs = preloadedPrefs()

/**
 * 当前主题模式；App 负责应用它并跟随系统外观变化。
 *
 * 初值必须来自 preload 首帧带下来的偏好：写成固定的 `atom('dark')` 时，渲染层
 * 一挂载就会用默认深色盖掉 preload 按 ui.json 画好的 data-theme，用户上次选的
 * 浅色要等打开设置页（异步 ui.get）才被纠正回来——也就是“每次启动都是深色，
 * 点一下设置才变亮”。缩放、列宽、草稿都走同一条 bootstrap 路径，这里也不例外。
 */
export const themeModeAtom = atom<ThemeMode>(prefs?.theme ?? 'dark')

function initialViewportWidth(): number {
  return typeof window === 'undefined' ? 1440 : window.innerWidth
}

/**
 * 右侧栏宽度（px）。
 *
 * 初值来自主进程持久化的偏好（preload 首帧前同步取到，重启不会先画一帧默认宽度），
 * 之后的修改由 App 写回 UiPrefsStore——不用 localStorage：它的落盘时机不确定，
 * 崩溃或强杀之后可能丢掉最后一次拖动。
 */
export const sidePanelWidthAtom = atom<number>(
  clampSidePanelWidth(prefs?.sidePanelWidth ?? DEFAULT_SIDE_PANEL_WIDTH, initialViewportWidth()),
)

/**
 * 把请求宽度夹到合理范围。
 *
 * 窗口变窄时上限跟着收（至少给对话区留 MIN_CHAT_WIDTH），但不低于 MIN，
 * 否则侧栏会被压成一条无法操作的窄带。非法值（历史脏数据/NaN）回落到默认值。
 */
export function clampSidePanelWidth(width: number, viewportWidth: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDE_PANEL_WIDTH
  const roomForPanel = viewportWidth - MIN_CHAT_WIDTH
  const max = Math.min(MAX_SIDE_PANEL_WIDTH, Math.max(MIN_SIDE_PANEL_WIDTH, roomForPanel))
  return Math.min(Math.max(Math.round(width), MIN_SIDE_PANEL_WIDTH), max)
}

/* --- 左侧会话列表宽度 -------------------------------------------------- */

/**
 * 左侧会话列表默认宽度（px）；双击分隔条时复位到它。
 */
export const DEFAULT_SIDEBAR_WIDTH = 220
/**
 * 再窄就放不下顶部品牌行与会话行本身。
 *
 * 品牌行是硬约束：`Nioma` 标识约 65px + 8px 间距 + Agent/Chat 模式切换约 98px
 * + brand-row 左右各 6px 内边距 ≈ 184px，加上侧栏左右各 14px 内边距，低于约
 * 212px 时切换按钮会被顶出右边框。这里取 216 留 4px 余量。
 *
 * 会话行：行尾有星标 / 归档 / 移除三个 26px 按钮，加上行内间距与标题按钮自身
 * 左右各 9px 内边距，固定占去约 92px；216 时标题还有约 78px，够显示省略后的五六字。
 * 分叉会话行首还多一个 20px 的分叉徽标，会再吃掉 20px（只影响分叉行，标题靠 tooltip 兜底）。
 */
export const MIN_SIDEBAR_WIDTH = 216
export const MAX_SIDEBAR_WIDTH = 420
/** 左侧栏之外（对话区 + 右侧栏）至少保留的宽度。 */
export const MIN_WORKSPACE_WIDTH = 700

/** 左侧会话列表宽度（px）：与右侧栏同一套持久化路径。 */
export const sidebarWidthAtom = atom<number>(
  clampSidebarWidth(prefs?.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH, initialViewportWidth()),
)

/** 与右侧栏同理：窗口变窄时收窄左侧栏，但保不挤出对话区。 */
export function clampSidebarWidth(width: number, viewportWidth: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH
  const roomForSidebar = viewportWidth - MIN_WORKSPACE_WIDTH
  const max = Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, roomForSidebar))
  return Math.min(Math.max(Math.round(width), MIN_SIDEBAR_WIDTH), max)
}

/**
 * 输入框草稿按对话分桶，key 见 `composerDraftKey`：已存在的会话用自己的 id，
 * 还没成会话的输入按模式分成 `new:agent` / `new:chat`。
 *
 * 初值来自主进程：preload 在首次绘制前就把 ui.json 里的草稿同步带下来了，
 * 所以重启后第一帧就是上次没发出去的内容，不存在“先空一帧再填回来”。
 * 之后的修改留在内存里，并以 400ms 防抖写回主进程。
 */
export const inlineFilesAtom = atom<Record<string, InlineFile[]>>({})
export const draftsAtom = atom<Record<string, string>>(initialDrafts(preloadedPrefs()))

/**
 * 会话被移除时连草稿一起丢掉：会话 id 不会再回来，留着只会在重启后
 * 被一条早已失效的输入顶出来。
 */
export const dropComposerDraftAtom = atom(null, (_get, set, sessionId: string) => {
  set(draftsAtom, (previous) => {
    if (!(sessionId in previous)) return previous
    const next = { ...previous }
    delete next[sessionId]
    return next
  })
  set(inlineFilesAtom, previous => {
    const next = { ...previous }
    delete next[sessionId]
    return next
  })
  set(dropTurnQueueAtom, sessionId)
  persistDraft(sessionId, '')
  // 阅读位置同理：会话没了，记住它读到哪一行也没有意义。
  forgetScrollPosition(sessionId)
})

/**
 * 把没发出去的文本放回草稿桶。
 *
 * 用在「这一轮根本没起跑」的回收上（例如用户在顾问咨询阶段按了停止）：`agent.send`
 * 的 `cancelled` 结果意味着话没交出去，文本就不该在界面上消失。目标桶已经有内容时
 * 不覆盖——那可能是用户已经写下的下一句。
 */
export const restoreComposerDraftAtom = atom(
  null,
  (get, set, input: { key: string; value: string }) => {
    if (!input.value) return
    if ((get(draftsAtom)[input.key] ?? '').trim()) return
    set(draftsAtom, (previous) => ({ ...previous, [input.key]: input.value }))
    persistDraft(input.key, input.value, draftFileRefs(input.value, get(inlineFilesAtom)[input.key] ?? []))
  },
)

/**
 * 发送失败时恢复正文，同时不丢掉用户在等待期间新写的内容。
 *
 * 目标桶已有内容时把恢复的正文放在前面、用户新写的接在后面；两者相同则只留一份。
 */
export const mergeComposerDraftAtom = atom(
  null,
  (get, set, input: { key: string; value: string }) => {
    if (!input.value) return
    const existing = get(draftsAtom)[input.key] ?? ''
    const next =
      !existing.trim()
        ? input.value
        : existing === input.value
          ? existing
          : `${input.value}\n${existing}`
    set(draftsAtom, (previous) => ({ ...previous, [input.key]: next }))
    persistDraft(input.key, next, draftFileRefs(next, get(inlineFilesAtom)[input.key] ?? []))
  },
)

/**
 * One-shot request to reveal a project file from the composer (e.g. a clicked
 * @ reference chip). SidePanel expands and switches to the files tab, and
 * FilesTab consumes the request by opening the file's preview tab.
 */
export const fileRevealAtom = atom<{ projectId: string; path: string } | null>(null)

/**
 * 侧栏「引用到输入框」的一次性请求：ChatView 把 `@相对路径` 追加进当前草稿并聚焦输入框。
 * 带 seq，同一路径可以连续引用多次（每次都是一次新请求）。
 */
export const composerReferenceAtom = atom<{ path: string; seq: number } | null>(null)

/**
 * 设置页正在录制快捷键。
 *
 * 录制期间主进程会摘掉菜单加速键，但 ⌘Q 的二次确认在渲染层，必须自己也让路：
 * 用户想把 ⌘Q 录成某个动作时，不能被当成退出确认。
 */
export const shortcutRecordingAtom = atom<boolean>(false)

/* --- ⌘Q 退出方式 ------------------------------------------------------- */

/**
 * ⌘Q 的退出方式：连按两次确认（默认）或长按到设定时长。
 *
 * 初值来自 preload 首帧带下来的偏好，设置页改动后同步写回主进程；
 * 退出守卫组件订阅这两个 atom，改完立刻生效，不需要重启。
 */
export const quitModeAtom = atom<QuitMode>(preloadedPrefs()?.quitMode ?? 'confirm')

/** 长按退出的按住时长（ms）；只有 quitMode 为 hold 时生效。 */
export const quitHoldMsAtom = atom<number>(preloadedPrefs()?.quitHoldMs ?? DEFAULT_QUIT_HOLD_MS)

/** 会话检索弹层是否打开（⌘F 或对话头部的搜索按钮）。 */
export const searchOpenAtom = atom<boolean>(false)

/**
 * 划词工具条「在对话中搜索」预填的一次性关键词。
 *
 * 打开弹层时消费一次并清空：用户关掉搜索再按 ⌘F 打开，看到的应是空白搜索框，
 * 而不是上一次划词的关键词。
 */
export const searchQuerySeedAtom = atom<string | null>(null)

/**
 * 检索结果要跳到的那一轮。
 *
 * 单独用一个 atom 而不是塞进消息状态：跳转是一次性意图，ChatView 滚过去之后
 * 就该清空；留在消息里会让“重新打开会话”又莫名其妙跳一次。
 */
export const focusTurnAtom = atom<string | null>(null)

/**
 * 执行详情抽屉的目标轮次。
 *
 * 消息底部的「执行详情」按钮和右侧「执行详情」Tab 共用同一个入口：谁点开都写这里，
 * ChatView 据此渲染现有抽屉；关闭时清空。
 */
export const executionDetailTargetAtom = atom<{ sessionId: string; runId: string } | null>(null)

/**
 * 从执行记录定位到对应对话消息（助手回复）。
 *
 * 与 focusTurnAtom 分开：检索跳转想落到整轮起点，执行记录对应的是助手那一轮回复，
 * 选择器与高亮都按助手消息来。
 */
export const executionAnchorAtom = atom<string | null>(null)

/** 执行记录被删除/清理后递增，让右侧列表重新拉取。 */
export const executionRecordsTickAtom = atom<number>(0)

/**
 * 当前会话的页面状态（地址、标题、加载中）。
 *
 * 由主进程推送（PAGE_IPC.STATE），渲染层只读：它驱动「页面」Tab 的标签、
 * 地址栏文案，以及面板要不要出现。
 */
export const pageViewStatesAtom = atom<Map<string, PageViewState>>(new Map())

/**
 * 当前会话的页面状态。
 *
 * 页面是**会话级**的：不同会话各有各的标签，切会话必须换一份状态，
 * 否则会出现「点不同会话页面都是同一个」。
 */
export const pageViewStateAtom = atom<PageViewState | null>((get) => {
  const states = get(pageViewStatesAtom)
  const sessionId = get(activeSessionIdAtom)
  return sessionId ? (states.get(sessionId) ?? null) : null
})

/** 写入某个会话的页面状态（主进程推送 / 本地导航后同步）。 */
export const setPageViewStateAtom = atom(null, (get, set, state: PageViewState) => {
  const next = new Map(get(pageViewStatesAtom))
  next.set(state.sessionId, state)
  set(pageViewStatesAtom, next)
})

/**
 * 布局 revision：渲染层全局单调递增，主进程据此丢弃晚到的旧布局。
 *
 * 基数用当前时间戳而不是 0：主进程把 lastRevision 记在**每个标签的记录上**，
 * 渲染层刷新（重载/热更新）后计数器归零会让所有旧标签的布局发布永远小于
 * lastRevision，视图再也贴不上（表现为切回旧标签永久空白，刷新页面也无效，
 * 只有新建标签正常）。基数从时间戳起步，新会话的 revision 天然大于旧值。
 */
let pageLayoutRevision = Date.now()
export function nextPageLayoutRevision(): number {
  pageLayoutRevision += 1
  return pageLayoutRevision
}

/**
 * 用户点选的页面元素。
 *
 * 它是「用户指的就是这个」的强信号：随下一轮注入提示词，让模型不必靠
 * 「那个红色的价格」去猜。发送后清空，避免悄悄带到之后的每一轮。
 */
/** 待发送的点选元素草稿：每条带自己的需求，最后一次性发出去。 */
export interface PickedElementDraft {
  id: string
  element: PickedElement
  note: string
}

/**
 * 点选草稿按会话存放：切换会话时各自的草稿互不干扰，切回来还在。
 * 读写都走 `picked-drafts.ts` 里绑定 activeSessionId 的会话派生原子。
 */
export const pickedDraftsStoreAtom = atom<Record<string, PickedElementDraft[]>>({})
