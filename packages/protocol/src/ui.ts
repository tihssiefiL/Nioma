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

export interface UiPrefs {
  theme: ThemeMode
  /** 整页缩放百分比（100 = 原始大小）；缺省时按 DEFAULT_UI_SCALE 处理。 */
  scale?: number
  /** 左侧会话列表宽度（px）；缺省时渲染层用自己的默认值。 */
  sidebarWidth?: number
  /** 右侧文件栏宽度（px）；缺省时渲染层用自己的默认值。 */
  sidePanelWidth?: number
  /** 主窗口尺寸记忆（px）；缺省时用出厂的 1200×800。 */
  windowBounds?: WindowBounds
  /** ⌘Q 退出方式；缺省时按连按两次确认。 */
  quitMode?: QuitMode
  /** 长按退出的按住时长（ms）；缺省时按 DEFAULT_QUIT_HOLD_MS。 */
  quitHoldMs?: number
  /** 输入框草稿：桶键（会话 id 或 `new:<mode>`）→ 未发送的文本。 */
  composerDrafts?: Record<string, string>
  /** 快捷键覆盖表：动作 id → accelerator；缺省或缺失的动作走默认键。 */
  shortcuts?: Record<string, string>
}

/** 局部更新：只带需要改的字段，其余保持存储里的值。 */
export interface UiPrefsPatch {
  theme?: ThemeMode
  scale?: number
  sidebarWidth?: number
  sidePanelWidth?: number
  windowBounds?: WindowBounds
  quitMode?: QuitMode
  quitHoldMs?: number
  composerDrafts?: Record<string, string>
  shortcuts?: Record<string, string>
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
  /** 首帧就要用的快捷键覆盖表，避免设置页先画一遍默认键再跳。 */
  shortcuts?: Record<string, string>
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

/**
 * 主窗口尺寸记忆。只记宽高、不记位置：拔掉外接屏或改显示器排列后，
 * 记住的 (x, y) 可能把窗口落到可见区域外，而尺寸永远是安全的。
 */
export interface WindowBounds {
  width: number
  height: number
}

/** 与 createWindow 的 minWidth/minHeight 对齐：存更小的值窗口也撑不出来。 */
export const MIN_WINDOW_WIDTH = 900
export const MIN_WINDOW_HEIGHT = 600
/** 宽容上限：窗口可以横跨多块 4K/5K 屏，16384 已是 Chromium 的纹理上限。 */
export const MAX_WINDOW_SIZE = 16384

export function isWindowBounds(value: unknown): value is WindowBounds {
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

export const UI_IPC = {
  GET: 'ui:get',
  SET: 'ui:set',
  /** 单个输入框草稿的写入；空文本表示删除这个桶。 */
  SET_DRAFT: 'ui:setDraft',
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

export function isThemeMode(value: unknown): value is ThemeMode {
  return value === 'dark' || value === 'light' || value === 'system'
}

/* --- 输入框草稿 --------------------------------------------------------- */

/** 单个草稿的字符上限：再长就不像“没发出去的草稿”，截断比整份丢掉好。 */
export const MAX_DRAFT_CHARS = 64_000
/** 一个工作区最多保留几个草稿桶，避免 ui.json 无界增长。 */
export const MAX_DRAFT_BUCKETS = 100

/**
 * 草稿桶键：一个真实会话 id（UUID）或还没成会话的 `new:agent` / `new:chat`。
 * 只接受这两类形状，防止脏数据把 ui.json 当任意键值库用。
 */
const DRAFT_KEY_PATTERN = /^(?:new:(?:agent|chat)|[A-Za-z0-9-]{1,64})$/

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