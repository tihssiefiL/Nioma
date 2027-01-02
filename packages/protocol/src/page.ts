/**
 * 页面能力（Agent 浏览器）的共享契约。
 *
 * 这里只放类型与常量，不 import Electron —— 主进程、runtime（utilityProcess）、
 * 渲染层与 vitest 共用同一份定义。能力实现见
 * `apps/desktop/src/main/ipc/electron-page-session.ts`，纯策略见 `page-policy.ts`。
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

/**
 * 轻量页面摘要预算（Round 24.3.7）。
 *
 * page_open / page_act / page_wait 直接返回摘要，模型不必为「看一眼当前状态」再发一次
 * page_observe。摘要永远有界：元素数、单元素名、可见文本长度都在这里封顶，截断时显式说明。
 */
export const PAGE_SUMMARY_LIMITS = {
  /** 摘要列出的元素上限（可交互优先）。 */
  elements: 40,
  /** 摘要里单个元素名截断字符数。 */
  nameChars: 80,
  /** 摘要里的可见文本上限字符数。 */
  textChars: 600,
  /** 操作后等待界面稳定的上限（毫秒）。 */
  settleMs: 400,
  /** 提取时等待加载结束的上限（毫秒）；超过后不截图。 */
  screenshotReadyMs: 1_500,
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

/**
 * 轻量页面摘要：与一次完整观察同构，但元素与文本都有界。
 *
 * ref 属于 `generation`；摘要内的元素引用与该代际一致，可以直接用于下一次 page_act。
 */
export interface PageSummary {
  pageId: string
  url: string
  title: string
  generation: number
  loading: boolean
  elements: PageElement[]
  /** 是否因元素预算被截断（完整列表用 page_observe / page_find）。 */
  truncated: boolean
  counts: PageObservationCounts
  /** 有界可见文本摘要（来自 document.body.innerText）。 */
  text: string
  textTruncated: boolean
  /** 页面可见文本总长度；缺省表示未知。 */
  textLength?: number
  /** 截断时的后续读取指引。 */
  note?: string
}

/** 元素身份（不含 ref），只用于描述前后变化。 */
export interface PageElementIdentity {
  role: string
  name: string
}

/** 一次操作前后页面元素/导航的变化摘要。 */
export interface PageStateChange {
  /** 本次操作是否触发了文档导航（url 变化或跨文档跳转）。 */
  navigated: boolean
  /** 相比操作前观察新增的元素。 */
  added: PageElementIdentity[]
  /** 相比操作前观察消失的元素。 */
  removed: PageElementIdentity[]
  /** 变化列表是否因预算被截断。 */
  truncated: boolean
}

/** page_open 的返回：状态 + 打开后立即采集的轻量摘要。 */
export interface PageOpenResult extends PageState {
  summary: PageSummary
  /** 是否复用了已打开的同地址标签。 */
  reusedTab: boolean
}

/** page_act 的返回：操作后的状态变化 + 新的元素代号。 */
export interface PageActResult extends PageState {
  action: PageActAction
  /** 操作前的文档代际，便于判断代际是否变化。 */
  generationBefore: number
  change: PageStateChange
  /** 操作后的轻量摘要；其中的 ref 属于返回的 generation。 */
  summary: PageSummary
  /** 页面仍在加载或仍有异步处理（如 aria-busy / progressbar）：应 page_wait 而不是重复点击。 */
  pending: boolean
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
  /** 同一次调用里顺带截取视口 PNG（与提取内容校验同一页面状态）；默认 false。 */
  screenshot?: boolean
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
  /** 提取时页面所处的文档代际。 */
  generation?: number
  /** 与文本同时请求的截图；仅在一致性校验通过后出现。 */
  screenshot?: PageScreenshotResult
  /** 截图失败或与提取状态不一致时的原因（已提取的文本仍然有效）。 */
  screenshotError?: string
  /** 本次提取与截图的组合状态。 */
  consistency?: 'same_state' | 'state_changed' | 'screenshot_failed' | 'skipped_loading' | 'screenshot_not_requested'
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
  /** 回显本次等待条件。 */
  condition?: PageWaitCondition
  /** 条件满足/超时时的文档代际（summary 中的 ref 属于该代际）。 */
  generation?: number
  loading?: boolean
  /** 条件满足的证据（命中文本片段 / 当前地址 / 命中元素描述），有界。 */
  evidence?: string
  /** 条件满足后的轻量摘要（仅在 matched 时返回；ref 有效）。 */
  summary?: PageSummary
  /** 超时未满足条件。 */
  timedOut?: boolean
  /** 等待期间的可读错误说明。 */
  error?: string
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
  /** 要贴上去的标签；省略时用会话的激活标签。 */
  pageId?: string
  revision: number
  visible: boolean
  bounds: { x: number; y: number; width: number; height: number }
}

/** 一个标签的摘要（面板顶部标签条用）。 */
export interface PageTabInfo {
  pageId: string
  title: string
  url: string
  loading: boolean
  active: boolean
}

/**
 * 页面当前对外状态；渲染层的地址栏与 Tab 标签都读它。
 *
 * 状态按**会话**归属：切会话时面板必须换到那个会话自己的页面，
 * 否则会出现「点不同会话都是同一个页面」。
 */
export interface PageViewState {
  sessionId: string
  /** 当前激活标签；没有标签时为 null。 */
  activePageId: string | null
  /** 该会话的所有标签（按打开顺序）。 */
  tabs: PageTabInfo[]
  /** 激活标签的地址/标题/加载态（方便渲染层直接用）。 */
  url: string
  title: string
  loading: boolean
  /** 该会话是否打开了页面；关闭后渲染层收起「页面」Tab。 */
  open: boolean
  /**
   * 页面聚焦信号：每次 page_open 成功后递增。
   * 渲染层据此自动展开右侧内置浏览器、清掉预览并定位到激活标签；
   * 即使打开的是已存在的同地址标签，也会重新聚焦一次。
   */
  focusToken?: number
  /** 最近一次加载失败的原因；地址栏重试成功后清空。 */
  error?: string | null
  /** 工具栏按钮的可用性（来自 WebContents 的历史栈）。 */
  canGoBack?: boolean
  canGoForward?: boolean
}

export const PAGE_IPC = {
  /** 渲染层 → 主进程：把原生视图贴到这个矩形上（或隐藏）。 */
  SET_LAYOUT: 'page:setLayout',
  /** 主进程 → 渲染层：当前会话的页面状态（地址、标题、加载中）。 */
  STATE: 'page:state',
} as const

export type PageIpcChannel = (typeof PAGE_IPC)[keyof typeof PAGE_IPC]

/**
 * 用户点选到的元素。
 *
 * 三档信息可靠度不同，UI 必须如实展示：`source` 只在开发模式成立（React 的
 * `_debugStack` 带 jsxDEV 调用栈），生产构建里组件名还会被压成单字母。
 */
export interface PickedElement {
  /** 稳定选择器：同名元素多的时候这是唯一可靠的身份。 */
  selector: string
  tag: string
  id: string | null
  classes: string[]
  role: string | null
  ariaLabel: string | null
  /** 文本预览（截断），用于让人确认点对了。 */
  text: string
  box: { x: number; y: number; width: number; height: number }
  /** React 组件链（由内向外，最多 5 层）；非 React 页面为空。 */
  componentChain: string[]
  /** 源码位置；拿不到就是 null，不猜。 */
  source: { path: string; line: number; column: number } | null
  /** 样式来源；开发态能指到具体 css 文件与行。 */
  styleSource: { path: string; line: number | null } | null
  pageUrl: string
  pageTitle: string
}

/** 地址栏、刷新与标签切换：用户直接在面板里操作，不经过 Agent 工具。 */
export const PAGE_NAV_IPC = {
  NAVIGATE: 'page:navigate',
  RELOAD: 'page:reload',
  SELECT_TAB: 'page:selectTab',
  CLOSE_TAB: 'page:closeTab',
  /** 拉取某会话的当前状态：切会话时渲染层要主动问一次。 */
  STATE: 'page:state',
  BACK: 'page:back',
  FORWARD: 'page:forward',
  NEW_TAB: 'page:newTab',
} as const

export const PAGE_PICK_IPC = {
  /** 渲染层 → 主进程：进入拾取模式，等用户点选后返回结果（取消返回 null）。 */
  PICK: 'page:pick',
  /** 渲染层 → 主进程：退出拾取模式。 */
  CANCEL: 'page:cancelPick',
  /** 渲染层 → 主进程：按草稿列表重绘页面标注（空数组即清除）。 */
  SET_ANNOTATIONS: 'page:setAnnotations',
} as const

export type PagePickIpcChannel = (typeof PAGE_PICK_IPC)[keyof typeof PAGE_PICK_IPC]

/**
 * 消息里保留的元素引用（紧凑版）。
 *
 * 只存展示与追溯需要的最小信息：整份 PickedElement 里的盒模型、样式来源
 * 对历史记录没有意义，存了只会让会话文件变大。
 */
export interface PickedElementRef {
  selector: string
  /** 用户对这一处的要求；历史记录里要能看出当时想改什么。 */
  note?: string
  /** 展示用标签：组件名优先，没有就用标签名。 */
  label: string
  /** 源码位置；行号为 0 表示只有文件级定位（Vue 拿不到行号）。 */
  source: { path: string; line: number } | null
  text: string
}

/**
 * 一条「元素 + 需求」。
 *
 * 批量点选的场景是：页面上多处要改，用户逐个点元素、各写一句要改成什么，
 * 最后一次性发出去。所以需求必须**跟着元素走**，不能只发一串元素让模型猜
 * 哪条需求对应哪个元素。
 */
export interface SelectedElementRequest {
  element: PickedElement
  /** 用户对这一处的要求；为空表示「就看看这个元素」。 */
  note: string
}
