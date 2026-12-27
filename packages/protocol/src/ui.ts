import type { TerminalTabLimits } from './terminal'
import type { SessionMode } from './project'
import { isProfileId, type ProfileId } from './terminal'

/** Theme preference: fixed dark/light or follow the OS appearance. */
export type ThemeMode = 'dark' | 'light' | 'system'

/**
 * ⌘Q 退出方式。
 *
 * - `confirm`：第一次按下只弹提示，窗口内再按一次才退出（默认，最稳）；
 * - `hold`：按住到设定时长才退出，松手或超时即取消。
 *
 * 两种方式都只依赖 keydown，不依赖 keyup 一定送达，注入/合成按键环境下也不会误判。
 */
export type QuitMode = 'hold' | 'confirm'

export const QUIT_MODES: readonly QuitMode[] = ['hold', 'confirm']

export function isQuitMode(value: unknown): value is QuitMode {
  return value === 'hold' || value === 'confirm'
}

/** 连按确认的窗口：第一次按下后多久内再按一次才算数。 */
export const QUIT_CONFIRM_MS = 3000

/** 长按退出的默认时长（ms）。 */
export const DEFAULT_QUIT_HOLD_MS = 1000
/** 太短等于没防误触，太长会让人以为没反应。 */
export const MIN_QUIT_HOLD_MS = 500
export const MAX_QUIT_HOLD_MS = 5000

export function isQuitHoldMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_QUIT_HOLD_MS &&
    value <= MAX_QUIT_HOLD_MS
  )
}

/**
 * 上次退出时正在看的视图：Agent/Chat、当前项目、当前会话。
 *
 * 只用于**恢复显示**，不参与任何权限判断：值再脏也只是选错一行，
 * 文件与命令的边界仍然由 WorkspaceGrant 决定。
 */
export interface SelectionRestore {
  mode: SessionMode
  /** 当前项目（Agent 标签选中的项目）；Chat 标签没有项目，或还没选过时为 null。 */
  projectId: string | null
  /** 当前会话；停在「新对话」空状态时为 null。 */
  sessionId: string | null
  /**
   * 两个标签各自记住的会话：`agent` 记 Agent 标签上次停在的项目会话，
   * `chat` 记 Chat 标签上次停在的通用会话。旧记录没有这个字段，
   * 读取时回落到 `sessionId`。
   */
  sessionByMode?: Partial<Record<SessionMode, string | null>>
}

/** 与项目/会话 id 同一形状（UUID 或测试里的短标识），不接受任意长文本。 */
const ID_SHAPE_PATTERN = /^[A-Za-z0-9-]{1,64}$/

function isOptionalId(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && ID_SHAPE_PATTERN.test(value))
}

/** `sessionByMode` 是可选的：只认 agent / chat 两个键，值必须是合法 id 或 null。 */
function isSessionByMode(value: unknown): boolean {
  if (value === undefined) return true
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const map = value as Record<string, unknown>
  for (const key of Object.keys(map)) {
    if (key !== 'agent' && key !== 'chat') return false
    if (!isOptionalId(map[key])) return false
  }
  return true
}

export function isSelectionRestore(value: unknown): value is SelectionRestore {
  if (typeof value !== 'object' || value === null) return false
  const selection = value as Partial<SelectionRestore>
  return (
    (selection.mode === 'agent' || selection.mode === 'chat') &&
    isOptionalId(selection.projectId) &&
    isOptionalId(selection.sessionId) &&
    isSessionByMode(selection.sessionByMode)
  )
}

export type DraftFileRef =
  | { token: string; attachmentId: string }
  | { token: string; path: string; dir: boolean }

export interface UiPrefs {
  terminalTabLimits?: TerminalTabLimits
  theme: ThemeMode
  /** 整页缩放百分比（100 = 原始大小）；缺省时按 DEFAULT_UI_SCALE 处理。 */
  scale?: number
  /** 左侧会话列表宽度（px）；缺省时渲染层用自己的默认值。 */
  sidebarWidth?: number
  /** 右侧文件栏宽度（px）；缺省时渲染层用自己的默认值。 */
  sidePanelWidth?: number
  /** 主窗口尺寸记忆（px）；缺省时用出厂的 1200×800。 */
  windowBounds?: WindowBounds
  /** 上次关闭时的窗口状态；缺省时按普通窗口打开。 */
  windowState?: WindowState
  /** ⌘Q 退出方式；缺省时按连按两次确认。 */
  quitMode?: QuitMode
  /** 长按退出的按住时长（ms）；缺省时按 DEFAULT_QUIT_HOLD_MS。 */
  quitHoldMs?: number
  /** 输入框草稿：桶键（会话 id 或 `new:<mode>`）→ 未发送的文本。 */
  composerDrafts?: Record<string, string>
  composerDraftFiles?: Record<string, DraftFileRef[]>
  /** 快捷键覆盖表：动作 id → accelerator；缺省或缺失的动作走默认键。 */
  shortcuts?: Record<string, string>
  /** 启动恢复用的视图记忆；缺省时按侧栏默认规则挑一个。 */
  selection?: SelectionRestore
  /** 右侧栏当前标签；缺省时停在「文件」。 */
  sidePanelTab?: SidePanelTab
  /** 右侧栏是否收起；缺省时展开。 */
  sidePanelCollapsed?: boolean
  /** Git 改动列表的显示方式；缺省时展平列表。 */
  gitChangeView?: GitChangeView
  /**
   * 右侧栏打开着的文件预览标签（按打开顺序）。
   *
   * 只恢复文件型标签，恢复后仍然走原来的存活剪枝：项目文件找不到就清掉，
   * 项目/会话被删了也一并清掉，不会在标签条里留下一排点开就报错的死标签。
   */
  previewTabs?: PreviewTabRecord[]
  /**
   * 每个会话的阅读位置（滚动容器的 scrollTop）。
   *
   * 会话 id → scrollTop；写入时重新插入到末尾，超出 MAX_SCROLL_BUCKETS 就丢掉
   * 最早的条目（近似“最近读过的会话留下”）。
   */
  scrollPositions?: Record<string, number>
  /**
   * 每个会话的阅读锚点（第十四轮）：消息 id + 相对视口偏移 + 是否贴底。
   * 与旧的像素 scrollPositions 并存：旧数据继续可读，新会话优先写锚点。
   */
  scrollAnchors?: Record<string, ScrollAnchorRecord>
  /** 底部终端面板高度（px）；缺省按 TERMINAL_DEFAULT_HEIGHT。 */
  terminalHeight?: number
  /** 按平台区分的默认 Shell 偏好；缺省按平台自动探测。 */
  terminalShell?: TerminalShellPrefs
  /** 角落通知的展示位置；缺省时右下角。 */
  notifyPlacement?: NotificationPlacement
  /** 通知默认展示时长（ms）；缺省按 DEFAULT_NOTIFY_DURATION_MS。 */
  notifyDurationMs?: number
}

/** 局部更新：只带需要改的字段，其余保持存储里的值。 */
export interface UiPrefsPatch {
  terminalTabLimits?: TerminalTabLimits
  theme?: ThemeMode
  scale?: number
  sidebarWidth?: number
  sidePanelWidth?: number
  windowBounds?: WindowBounds
  windowState?: WindowState
  quitMode?: QuitMode
  quitHoldMs?: number
  composerDrafts?: Record<string, string>
  composerDraftFiles?: Record<string, DraftFileRef[]>
  shortcuts?: Record<string, string>
  /** `null` 表示清掉已有的视图记忆（例如用户清空了所有项目）。 */
  selection?: SelectionRestore | null
  sidePanelTab?: SidePanelTab
  sidePanelCollapsed?: boolean
  gitChangeView?: GitChangeView
  /** `null` 表示关掉所有预览标签。 */
  previewTabs?: PreviewTabRecord[] | null
  /** `null` 表示清掉所有会话的阅读位置。 */
  scrollPositions?: Record<string, number> | null
  /** `null` 表示清掉所有会话的阅读锚点。 */
  scrollAnchors?: Record<string, ScrollAnchorRecord> | null
  terminalHeight?: number
  /** `null` 表示清掉全部平台的默认 Shell 偏好。 */
  terminalShell?: TerminalShellPrefs | null
  notifyPlacement?: NotificationPlacement
  notifyDurationMs?: number
}

/** Resolved payload for the synchronous pre-paint bootstrap in preload. */
export interface UiBootstrap {
  theme: ThemeMode
  resolved: 'dark' | 'light'
  /** 界面缩放百分比；缺省时渲染层按 DEFAULT_UI_SCALE 显示。 */
  scale?: number
  /** 首帧就要用的列宽，避免挂载后再跳一次宽度。 */
  sidebarWidth?: number
  sidePanelWidth?: number
  /** 首帧就要生效的退出方式与时序，避免第一下 ⌘Q 走错逻辑。 */
  quitMode?: QuitMode
  quitHoldMs?: number
  /** 首帧就要用的输入框草稿，避免重启后先画一帧空输入框。 */
  composerDrafts?: Record<string, string>
  composerDraftFiles?: Record<string, DraftFileRef[]>
  /** 首帧就要用的快捷键覆盖表，避免设置页先画一遍默认键再跳。 */
  shortcuts?: Record<string, string>
  /**
   * 上次退出时正在看的视图，首帧就要用。
   *
   * 放 bootstrap 而不是等异步 ui.get：否则首帧会先按默认规则选中一个项目/会话，
   * 等记忆读回来再跳一次，用户看到的是“打开应用后界面自己跳了一下”。
   */
  selection?: SelectionRestore
  /** 首帧就要用的右侧栏标签：晚一帧会先画「文件」再跳。 */
  sidePanelTab?: SidePanelTab
  /** 首帧就要用的侧栏折叠/Git 视图/预览标签。 */
  sidePanelCollapsed?: boolean
  gitChangeView?: GitChangeView
  previewTabs?: PreviewTabRecord[]
  /** 各会话的阅读位置，直接带下去避免挂载后异步读一次。 */
  scrollPositions?: Record<string, number>
  /** 各会话的阅读锚点（新格式，优先于像素位置）。 */
  scrollAnchors?: Record<string, ScrollAnchorRecord>
  /** 底部终端面板高度与按平台的默认 Shell。 */
  terminalHeight?: number
  terminalShell?: TerminalShellPrefs
  /** 角落通知的展示位置，挂载时就要用。 */
  notifyPlacement?: NotificationPlacement
  /** 通知默认展示时长，挂载时就要用。 */
  notifyDurationMs?: number
}

/**
 * 界面缩放：整页缩放（文字、间距、图标一起放大），不是只放大字号。
 *
 * 默认值刻意高于 100：13px 正文字号在 macOS 上偏小，1200px 窗口里读起来吃力，
 * 所以出厂就是 110%。用户显式改成 100 才是原始大小。
 */
export const DEFAULT_UI_SCALE = 110
/** 再小就点不准按钮，也读不清 11px 的辅助文字。 */
export const MIN_UI_SCALE = 80
/** 再大 1200px 窗口里放不下左右两栏加对话区。 */
export const MAX_UI_SCALE = 150
/** 设置页按钮和 ⌘+ / ⌘- 的调整步长。 */
export const UI_SCALE_STEP = 5

export function isUiScale(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_UI_SCALE &&
    value <= MAX_UI_SCALE
  )
}

/** 夹到合法范围；非法值回落到默认缩放。 */
export function clampUiScale(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UI_SCALE
  return Math.min(Math.max(Math.round(value), MIN_UI_SCALE), MAX_UI_SCALE)
}

/** 列宽的绝对允许范围（渲染层还会按窗口尺寸再夹一次）。 */
export const MIN_LAYOUT_WIDTH = 120
export const MAX_LAYOUT_WIDTH = 2000

export function isLayoutWidth(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_LAYOUT_WIDTH &&
    value <= MAX_LAYOUT_WIDTH
  )
}

/* --- 内置终端偏好 ------------------------------------------------------ */

/** 按平台区分的默认 Shell（键与 NodeJS.Platform 对齐，只留支持的三个）。 */
export type TerminalPlatformKey = 'darwin' | 'win32' | 'linux'

export type TerminalShellPrefs = Partial<Record<TerminalPlatformKey, ProfileId>>

export const TERMINAL_PLATFORM_KEYS: readonly TerminalPlatformKey[] = ['darwin', 'win32', 'linux']

/** 底部终端面板高度：默认 260，最小 150；上方至少保留约 260 CSS px 由渲染层夹取。 */
export const TERMINAL_DEFAULT_HEIGHT = 260
export const TERMINAL_MIN_HEIGHT = 150
export const TERMINAL_MAX_HEIGHT = 900
/** 面板展开时上方工作区至少保留的高度（CSS px）。 */
export const TERMINAL_RESERVED_TOP = 260

export function isTerminalHeight(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TERMINAL_MIN_HEIGHT &&
    value <= TERMINAL_MAX_HEIGHT
  )
}

export function sanitizeTerminalShellPrefs(value: unknown): TerminalShellPrefs {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const prefs: TerminalShellPrefs = {}
  for (const key of TERMINAL_PLATFORM_KEYS) {
    const entry = (value as Record<string, unknown>)[key]
    if (isProfileId(entry)) prefs[key] = entry
  }
  return prefs
}

/**
 * 主窗口的窗口状态。
 *
 * 尺寸与位置只管“还原后的正常窗口”，最大化/全屏是另一层状态：macOS 上双击标题栏
 * 做的是 Zoom（`maximize`），绿色按钮进的是独立空间的 native fullscreen。两者都要
 * 跟着重启还原，否则用户每次重开都要再双击一次。
 */
export type WindowState = 'normal' | 'maximized' | 'fullscreen'

export function isWindowState(value: unknown): value is WindowState {
  return value === 'normal' || value === 'maximized' || value === 'fullscreen'
}

/**
 * 主窗口尺寸与位置记忆。
 *
 * 位置是可选字段：拔掉外接屏、改了显示器排列之后，记住的 (x, y) 可能落在可见
 * 区域之外。主进程创建窗口时会拿它和各显示器的可用区域比对，看不到就当作没存
 * （见 services/window-placement）。所以存下来的坐标只代表“上次确实在这里”，
 * 能不能用由那一步决定。
 */
export interface WindowBounds {
  width: number
  height: number
  /** 窗口左上角屏幕坐标；缺省表示只记尺寸。 */
  x?: number
  y?: number
}

/** 与 createWindow 的 minWidth/minHeight 对齐：存更小的值窗口也撑不出来。 */
export const MIN_WINDOW_WIDTH = 900
export const MIN_WINDOW_HEIGHT = 600
/** 宽容上限：窗口可以横跨多块 4K/5K 屏，16384 已是 Chromium 的纹理上限。 */
export const MAX_WINDOW_SIZE = 16384
/** 多屏排列可能出现负坐标（副屏在主屏左边），但不会是无穷大。 */
export const MAX_WINDOW_COORD = 32768

function isWindowCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_WINDOW_COORD
}

/** 尺寸本身是否合法（不管坐标）；读盘时用它做兜底。 */
export function isWindowSize(value: unknown): value is { width: number; height: number } {
  if (typeof value !== 'object' || value === null) return false
  const bounds = value as Partial<WindowBounds>
  return (
    typeof bounds.width === 'number' &&
    Number.isFinite(bounds.width) &&
    bounds.width >= MIN_WINDOW_WIDTH &&
    bounds.width <= MAX_WINDOW_SIZE &&
    typeof bounds.height === 'number' &&
    Number.isFinite(bounds.height) &&
    bounds.height >= MIN_WINDOW_HEIGHT &&
    bounds.height <= MAX_WINDOW_SIZE
  )
}

export function isWindowBounds(value: unknown): value is WindowBounds {
  if (!isWindowSize(value)) return false
  const bounds = value as Partial<WindowBounds>
  // 坐标可以整体缺省（旧版本只存了尺寸），但不能只存一半。
  if (bounds.x === undefined && bounds.y === undefined) return true
  return isWindowCoord(bounds.x) && isWindowCoord(bounds.y)
}

export const UI_IPC = {
  GET: 'ui:get',
  SET: 'ui:set',
  /** 单个输入框草稿的写入；空文本表示删除这个桶。 */
  SET_DRAFT: 'ui:setDraft',
  /** 单个会话的阅读位置写入；主进程自己合并，渲染层不必回传整张表。 */
  SET_SCROLL: 'ui:setScroll',
  /** 单个会话的阅读锚点写入（消息 id + 视口偏移）；null 表示删除。 */
  SET_SCROLL_ANCHOR: 'ui:setScrollAnchor',
  /** ipcRenderer.sendSync channel used before first paint to avoid a flash. */
  GET_SYNC: 'ui:getSync',
  /** 主进程改了偏好（例如菜单栏 ⌘+）后推给渲染层，让设置页保持同步。 */
  CHANGED: 'ui:changed',
  /** 菜单栏/快捷键触发的命令推给渲染层执行（见 protocol/shortcuts）。 */
  COMMAND: 'ui:command',
  /** 渲染层请求关闭自己的窗口（⇧⌘W 的关闭动作）。 */
  CLOSE_WINDOW: 'ui:closeWindow',
  /** ⌘Q 二次确认通过后由渲染层请求退出应用。 */
  QUIT: 'ui:quit',
  /**
   * 设置页正在录制快捷键：主进程临时摘下菜单加速键。
   * 不摘的话，按 ⌘N 这类已注册的组合会直接触发命令，渲染层永远录不到。
   */
  RECORDING: 'ui:recording',
} as const

export const THEME_MODES: readonly ThemeMode[] = ['dark', 'light', 'system']

/* --- 右侧栏标签 ------------------------------------------------------- */

/** 右侧栏的标签页：文件/改动/Git 对 Chat 也有意义，其余是 Agent 专属的。 */
export type SidePanelTab =
  | 'files'
  | 'changes'
  | 'git'
  | 'memory'
  | 'todos'
  | 'skills'
  | 'shell'
  | 'page'
  | 'execution'

export const SIDE_PANEL_TABS: readonly SidePanelTab[] = [
  'files',
  'changes',
  'git',
  'memory',
  'todos',
  'skills',
  'shell',
  'page',
  'execution',
]

export function isSidePanelTab(value: unknown): value is SidePanelTab {
  return SIDE_PANEL_TABS.includes(value as SidePanelTab)
}

/* --- Git 改动列表的显示方式 ------------------------------------------ */

/** 改动列表展平显示，还是按目录树显示。 */
export type GitChangeView = 'list' | 'tree'

export function isGitChangeView(value: unknown): value is GitChangeView {
  return value === 'list' || value === 'tree'
}

/* --- 角落通知的展示位置 ------------------------------------------ */

/** 角落通知的展示位置：四个角落之一；缺省时右下角。 */
export type NotificationPlacement = 'top-right' | 'bottom-right' | 'top-left' | 'bottom-left'

export const NOTIFICATION_PLACEMENTS: NotificationPlacement[] = ['top-right', 'top-left', 'bottom-right', 'bottom-left']

export function isNotificationPlacement(value: unknown): value is NotificationPlacement {
  return NOTIFICATION_PLACEMENTS.includes(value as NotificationPlacement)
}

/** 通知默认展示时长：未显式指定 durationMs 的通知按它自动关闭；0 表示一直停留。 */
export const DEFAULT_NOTIFY_DURATION_MS = 10000
export const MIN_NOTIFY_DURATION_MS = 3000
export const MAX_NOTIFY_DURATION_MS = 60000

/** 展示时长只在出厂档位里选：不合法或缺省都回落默认 10 秒。 */
export const NOTIFY_DURATION_PRESETS = [5000, 10000, 15000, 30000, 60000] as const

export function isNotifyDurationMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value === Math.round(value) &&
    value >= MIN_NOTIFY_DURATION_MS &&
    value <= MAX_NOTIFY_DURATION_MS
  )
}

/* --- 链接打开方式 ----------------------------------------------------- */

/** Markdown 里的链接默认在哪里打开：Nioma 内置浏览器（右侧「页面」面板）或系统默认浏览器。 */
export type LinkOpenMode = 'in-app' | 'system'

export const DEFAULT_LINK_OPEN_MODE: LinkOpenMode = 'in-app'

export function isLinkOpenMode(value: unknown): value is LinkOpenMode {
  return value === 'in-app' || value === 'system'
}

/* --- 预览标签 --------------------------------------------------------- */

/**
 * 右侧栏预览标签的持久化形态。
 *
 * 只存**文件型**标签（项目文件、会话生成文件）：它们的 id、标题、标签名都可以
 * 从这三个字段重新推出，不必把带分隔符的运行时 id 写进磁盘。附件与引用标签的
 * id 是会话内的瞬时句柄（附件被删、引用被撤销后就不再有效），不存。
 */
export interface PreviewTabRecord {
  kind: 'project' | 'generated'
  /** kind=project 时的所属项目。 */
  projectId?: string
  /** kind=generated 时的所属会话。 */
  sessionId?: string
  /** 项目内 / 生成目录下的相对路径。 */
  path: string
}

/** 最多记住多少条：够还原一排标签，又不至于让 ui.json 无界增长。 */
export const MAX_PREVIEW_TABS = 20
/** 相对路径长度上限；再长也不像项目里的真实文件。 */
export const MAX_PREVIEW_PATH_CHARS = 1024

/**
 * 相对路径的合法性：不能是绝对路径、不能带 `..` 段、不能有控制字符。
 *
 * 这条校验只为拦住“把 ui.json 当任意路径表用”的脏数据；真正的读文件仍然要过
 * 主进程的 WorkspaceGrant，恢复标签不会凭空扩大权限。
 */
function isRelativePreviewPath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!value || value.length > MAX_PREVIEW_PATH_CHARS) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) return false
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false
  return !value.split(/[\\/]/).some((segment) => segment === '..' || segment === '')
}

/** 清洗存储里的预览标签：形状不对、所有者不匹配、重复的一律丢掉。 */
export function sanitizePreviewTabs(value: unknown): PreviewTabRecord[] {
  if (!Array.isArray(value)) return []
  const tabs: PreviewTabRecord[] = []
  const seen = new Set<string>()

  for (const entry of value) {
    if (tabs.length >= MAX_PREVIEW_TABS) break
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Partial<PreviewTabRecord>
    if (!isRelativePreviewPath(record.path)) continue

    if (record.kind === 'project') {
      const projectId = record.projectId
      if (typeof projectId !== 'string' || !ID_SHAPE_PATTERN.test(projectId)) continue
      const key = `project\u0000${projectId}\u0000${record.path}`
      if (seen.has(key)) continue
      seen.add(key)
      tabs.push({ kind: 'project', projectId, path: record.path })
      continue
    }

    if (record.kind === 'generated') {
      const sessionId = record.sessionId
      if (typeof sessionId !== 'string' || !ID_SHAPE_PATTERN.test(sessionId)) continue
      const key = `generated\u0000${sessionId}\u0000${record.path}`
      if (seen.has(key)) continue
      seen.add(key)
      tabs.push({ kind: 'generated', sessionId, path: record.path })
    }
  }

  return tabs
}

/* --- 会话阅读位置 ----------------------------------------------------- */

/** 一个会话只记一个位置，这里限制的是“记住多少个会话”，防 ui.json 无界增长。 */
export const MAX_SCROLL_BUCKETS = 100
/** 再长的对话也滚不到这么远（像素）；超出就当脏数据丢掉。 */
export const MAX_SCROLL_TOP = 5_000_000

/** 会话阅读锚点：恢复时优先挂载锚点登录附近消息并还原相对视口偏移。 */
export interface ScrollAnchorRecord {
  messageId: string
  /** 锚点消息顶部相对滚动容器顶部的像素偏移（可为负，例如消息已滚过容器顶）。 */
  offset: number
  nearBottom: boolean
  /** 容器宽度/缩放/字体组成的布局版本；变化后只作为近似参考。 */
  layoutVersion: string
  /** 兼容回退：记录时的像素 scrollTop。 */
  scrollTop: number
  updatedAt: number
}

export function isScrollAnchor(value: unknown): value is ScrollAnchorRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.messageId === 'string' &&
    record.messageId.length > 0 &&
    record.messageId.length <= 256 &&
    typeof record.offset === 'number' &&
    Number.isFinite(record.offset) &&
    Math.abs(record.offset) <= MAX_SCROLL_TOP &&
    typeof record.nearBottom === 'boolean' &&
    typeof record.layoutVersion === 'string' &&
    record.layoutVersion.length <= 128 &&
    isScrollTop(record.scrollTop) &&
    typeof record.updatedAt === 'number' &&
    Number.isFinite(record.updatedAt)
  )
}

export function sanitizeScrollAnchors(value: unknown): Record<string, ScrollAnchorRecord> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const anchors: Record<string, ScrollAnchorRecord> = {}
  let buckets = 0
  for (const [sessionId, raw] of Object.entries(value as Record<string, unknown>)) {
    if (buckets >= MAX_SCROLL_BUCKETS) break
    if (!ID_SHAPE_PATTERN.test(sessionId) || !isScrollAnchor(raw)) continue
    anchors[sessionId] = {
      messageId: raw.messageId,
      offset: Math.round(raw.offset),
      nearBottom: raw.nearBottom,
      layoutVersion: raw.layoutVersion,
      scrollTop: Math.round(raw.scrollTop),
      updatedAt: Math.round(raw.updatedAt),
    }
    buckets += 1
  }
  return anchors
}

export function isScrollTop(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SCROLL_TOP
  )
}

/**
 * 把存储里的阅读位置清洗成可用形态：键不是 id 形状、值不是合法偏移的一律丢掉。
 * 脏数据只会让那个会话从头开始读，不会影响其他会话。
 */
export function sanitizeScrollPositions(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const positions: Record<string, number> = {}
  let buckets = 0

  for (const [sessionId, top] of Object.entries(value as Record<string, unknown>)) {
    if (buckets >= MAX_SCROLL_BUCKETS) break
    if (!ID_SHAPE_PATTERN.test(sessionId) || !isScrollTop(top)) continue
    positions[sessionId] = Math.round(top)
    buckets += 1
  }

  return positions
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'dark' || value === 'light' || value === 'system'
}

/* --- 输入框草稿 --------------------------------------------------------- */

/** 单个草稿的字符上限：再长就不像“没发出去的草稿”，截断比整份丢掉好。 */
export const MAX_DRAFT_CHARS = 1_000_000
/** 一个工作区最多保留几个草稿桶，避免 ui.json 无界增长。 */
export const MAX_DRAFT_BUCKETS = 100

/**
 * 草稿桶键：一个真实会话 id（UUID）或还没成会话的 `new:agent` / `new:chat`。
 * 只接受这两类形状，防止脏数据把 ui.json 当任意键值库用。
 */
const DRAFT_KEY_PATTERN = /^(?:new:(?:agent|chat|general|project:[A-Za-z0-9_-]{1,64})|[A-Za-z0-9-]{1,64})$/

export function isComposerDraftKey(value: unknown): value is string {
  return typeof value === 'string' && DRAFT_KEY_PATTERN.test(value)
}

/**
 * 把存储里的草稿表清洗成可用形态：非法键、非字符串、空文本一律丢弃，
 * 超长草稿截断，桶数超上限后截掉后面的条目。
 */
export function sanitizeComposerDrafts(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const drafts: Record<string, string> = {}
  let buckets = 0

  for (const [key, text] of Object.entries(value as Record<string, unknown>)) {
    if (buckets >= MAX_DRAFT_BUCKETS) break
    if (!isComposerDraftKey(key) || typeof text !== 'string') continue
    const trimmed = text.slice(0, MAX_DRAFT_CHARS)
    if (!trimmed) continue
    drafts[key] = trimmed
    buckets += 1
  }

  return drafts
}