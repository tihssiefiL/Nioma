import { atom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import { DEFAULT_QUIT_HOLD_MS, DEFAULT_UI_SCALE } from '@nioma/protocol'
import type { PageViewState, QuitMode, ThemeMode, UiBootstrap } from '@nioma/protocol'
import { initialDrafts, persistDraft } from '../lib/composer-drafts'

/** Selected theme mode; App applies it and watches system changes. */
export const themeModeAtom = atom<ThemeMode>('dark')

/**
 * 界面缩放百分比（100 = 原始大小）。
 *
 * 真正的缩放由主进程写进 webContents 的 zoomFactor，这里只保存显示值：
 * 设置页要显示当前比例，菜单栏改了也要能把新值推回来。
 */
export const uiScaleAtom = atom<number>(preloadedPrefs()?.scale ?? DEFAULT_UI_SCALE)

/** Right side panel: active tab (agent mode only). */
export type SidePanelTab =
  | 'files'
  | 'changes'
  | 'git'
  | 'memory'
  | 'todos'
  | 'skills'
  | 'shell'
  | 'page'

export const sidePanelTabAtom = atomWithStorage<SidePanelTab>('nioma.sidePanelTab', 'files')

/** Right side panel: collapsed state persists across launches. */
export const sidePanelCollapsedAtom = atomWithStorage<boolean>('nioma.sidePanelCollapsed', false)

/** Git 改动列表的显示方式：平铺列表或按目录树。 */
export const gitChangeViewAtom = atomWithStorage<'list' | 'tree'>('nioma.gitChangeView', 'list')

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
  persistDraft(sessionId, '')
})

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
 * 检索结果要跳到的那一轮。
 *
 * 单独用一个 atom 而不是塞进消息状态：跳转是一次性意图，ChatView 滚过去之后
 * 就该清空；留在消息里会让“重新打开会话”又莫名其妙跳一次。
 */
export const focusTurnAtom = atom<string | null>(null)

/**
 * 当前会话的页面状态（地址、标题、加载中）。
 *
 * 由主进程推送（PAGE_IPC.STATE），渲染层只读：它驱动「页面」Tab 的标签、
 * 地址栏文案，以及面板要不要出现。
 */
export const pageViewStateAtom = atom<PageViewState | null>(null)

/** 布局 revision：渲染层全局单调递增，主进程据此丢弃晚到的旧布局。 */
let pageLayoutRevision = 0
export function nextPageLayoutRevision(): number {
  pageLayoutRevision += 1
  return pageLayoutRevision
}
