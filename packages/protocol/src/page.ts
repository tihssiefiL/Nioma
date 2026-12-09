/**
 * 页面能力（Agent 浏览器）的共享契约。
 *
 * 这里只放类型与常量，不 import Electron —— 主进程、runtime（utilityProcess）、
 * 渲染层与 vitest 共用同一份定义。能力实现见
 * `apps/desktop/src/main/services/page-session.ts`，纯策略见 `page-policy.ts`。
 *
 * 命名约定：工具名是 `page_*`（与 `web_fetch` / `web_search` 同风格，都是
 * 「对象 + 动作」），宿主方法名是对应的 `pageXxx`。
 */

/** 一页一窗口；超过这个尺寸的视口对模型没有更多信息价值，只是更贵的截图。 */
export const PAGE_DEFAULT_VIEWPORT = { width: 1280, height: 900 } as const

/** 观察预算：可交互元素优先占 2/3，其余留给语义上下文。 */
export const PAGE_LIMITS = {
  /** 默认返回元素数。 */
  observeElements: 240,
  /** 单次观察允许的最小/最大元素数。 */
  observeElementsMin: 20,
  observeElementsMax: 400,
  /** 交互元素名字截断。 */
  interactiveNameChars: 160,
  /** 上下文元素名字截断。 */
  nameChars: 80,
  /** 单次提取的正文上限。 */
  extractChars: 20_000,
  /** 单次脚本长度上限。 */
  scriptChars: 20_000,
  /** 截图字节上限；超过就让模型改用 page_extract。 */
  screenshotBytes: 1_500_000,
  /** 单次输入字符上限。 */
  fillChars: 10_000,
  /** 滚动距离上限。 */
  scrollDelta: 50_000,
} as const

/** 视口尺寸（CSS 像素）。 */
export interface PageViewport {
  width: number
  height: number
}

/** 页面当前状态，每次操作后返回，替代「只回一句成功」。 */
export interface PageState {
  pageId: string
  url: string
  title: string
  /** 文档代际；导航与重渲染后递增，ref 随之失效。 */
  generation: number
  loading: boolean
}

/** 一个可被模型引用的元素。 */
export interface PageElement {
  /** `r{generation}-{index}`；只在本代有效。 */
  ref: string
  role: string
  name: string
  /** 输入框、编辑器等可写入目标。 */
  editable?: boolean
}

/** 一次观察的产物。 */
export interface PageObservation {
  pageId: string
  url: string
  title: string
  generation: number
  elements: PageElement[]
  /** 是否因为预算被截断。 */
  truncated: boolean
  counts: PageObservationCounts
}

export interface PageObservationCounts {
  /** 无障碍树里通过基础筛选取出的候选数（截断前）。 */
  candidates: number
  /** 实际返回的可交互元素数。 */
  interactive: number
  /** 实际返回的语义上下文元素数。 */
  context: number
}

export type PageActAction = 'click' | 'fill' | 'press' | 'hover' | 'scroll' | 'select'

export interface PageSelectOption {
  value?: string
  label?: string
  index?: number
}

export interface PageActInput {
  action: PageActAction
  /** observe/find 返回的引用；优先于 selector。 */
  ref?: string
  /** 兜底定位；只在没有 ref 时使用。 */
  selector?: string
  /** fill 的整段文本。 */
  text?: string
  /** press 的按键名，如 Enter / Tab / ArrowDown。 */
  key?: string
  /** scroll 的纵向距离，正数向下。 */
  deltaY?: number
  /** scroll 的绝对位置，与 deltaY 二选一。 */
  position?: 'top' | 'bottom'
  /** select 的目标选项。 */
  option?: PageSelectOption
}

export type PageExtractMode = 'text' | 'markdown' | 'style' | 'box'

export interface PageExtractInput {
  /** 缺省为 document.body。 */
  selector?: string
  mode: PageExtractMode
  /** mode=style 时限定要读的属性，缺省读一组常用属性。 */
  properties?: string[]
  maxChars?: number
}

export interface PageBox {
  x: number
  y: number
  width: number
  height: number
}

export interface PageExtractResult {
  pageId: string
  url: string
  mode: PageExtractMode
  selector: string
  /** mode=text/markdown。 */
  text?: string
  /** 正文是否被 maxChars 截断。 */
  truncated?: boolean
  /** mode=style：属性名 → 计算值。 */
  styles?: Record<string, string>
  /** mode=box。 */
  box?: PageBox
}

export interface PageScreenshotResult {
  pageId: string
  url: string
  mimeType: 'image/png'
  /** base64，不含 data: 前缀；供模型看图。 */
  base64: string
  bytes: number
  width: number
  height: number
  /** 已保存到会话生成目录的相对路径；缺省表示宿主未启用落盘。 */
  file?: string
}

export type PageWaitKind = 'url' | 'text' | 'selector'

export interface PageWaitCondition {
  kind: PageWaitKind
  value: string
}

export interface PageWaitResult {
  pageId: string
  url: string
  matched: boolean
  /** 等待耗时，便于模型判断是否需要换条件。 */
  waitedMs: number
}

export interface PageFindQuery {
  role?: string
  name?: string
  /** name 是否精确匹配；默认子串匹配。 */
  exact?: boolean
  /** 1–50，默认 20。 */
  maxResults?: number
}

export interface PageOpenInput {
  /** http/https 地址；与 path 二选一。 */
  url?: string
  /** 项目内的 HTML 文件或含 index.html 的目录（绝对路径，已授权）；与 url 二选一。 */
  path?: string
  viewport?: PageViewport
}

// ===== 可见视图（P3）：渲染层挖洞 + 主进程贴原生视图 =====

/**
 * 渲染层上报的页面视图布局。
 *
 * WebContentsView 是原生子视图，天然绘制在 DOM 之上，CSS 管不了它的位置与层级，
 * 所以渲染层只能量出一个矩形交给主进程。`revision` 全局单调递增：切换 Tab、
 * 折叠面板、拖拽分隔条都会连续发布，主进程必须忽略晚到的旧布局，否则会出现
 * 「视图停在上一处位置」。
 */
export interface PageViewLayout {
  sessionId: string
  revision: number
  visible: boolean
  bounds: { x: number; y: number; width: number; height: number }
}

/** 页面当前对外状态；渲染层的地址栏与 Tab 标签都读它。 */
export interface PageViewState {
  sessionId: string
  pageId: string
  url: string
  title: string
  loading: boolean
  /** 该会话是否打开了页面；关闭后渲染层收起「页面」Tab。 */
  open: boolean
}

export const PAGE_IPC = {
  /** 渲染层 → 主进程：把原生视图贴到这个矩形上（或隐藏）。 */
  SET_LAYOUT: 'page:setLayout',
  /** 主进程 → 渲染层：当前会话的页面状态（地址、标题、加载中）。 */
  STATE: 'page:state',
} as const

export type PageIpcChannel = (typeof PAGE_IPC)[keyof typeof PAGE_IPC]
