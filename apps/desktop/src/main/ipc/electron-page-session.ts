/**
 * PageSessionService — 页面能力的执行后端（WebContentsView + CDP）。
 *
 * 为什么在 main：`WebContentsView`/`WebContents` 只能主进程创建，而 Agent 跑在
 * utilityProcess，只能经 HostRequest 反 RPC 调到这里。
 *
 * 两个形态共用同一份实现：
 * · 默认不挂载 —— 就是原来的隐藏页面，Agent 自己观察/截图；
 * · 渲染层上报布局后挂到主窗口 —— 用户能实时看到 Agent 正在操作的页面。
 * 原生视图盖在 DOM 之上，所以渲染层只能「挖洞 + 报矩形」，位置与层级由主进程控制。
 *
 * 三个不显然的设计点：
 * 1. `backgroundThrottling: false` —— 隐藏窗口默认会被降频，`capturePage`
 *    可能拿到空图。
 * 2. 所有操作按页面串行 —— CDP 命令交错会让「观察 → 点击」拿到错代际的坐标。
 * 3. ref 带代际 —— 任何导航/渲染变化都 `generation++`，旧 ref 直接报错，
 *    宁可让模型重新观察，也不能让它按旧坐标点到别的元素。
 */

import { WebContentsView, type BrowserWindow, type Session, type WebContents } from 'electron'
import {
  describeError,
  PAGE_LIMITS,
  PAGE_SUMMARY_LIMITS,
  type PageActInput,
  type PageActResult,
  type PageBox,
  type PageElement,
  type PageElementIdentity,
  type PageExtractInput,
  type PageExtractResult,
  type PageFindQuery,
  type PageObservation,
  type PageOpenInput,
  type PageOpenResult,
  type PageScreenshotResult,
  type PageState,
  type PageStateChange,
  type PageSummary,
  type PageViewport,
  type PickedElement,
  type PageViewLayout,
  type PageViewState,
  type PageWaitCondition,
  type PageWaitResult,
} from '@nioma/protocol'
import {
  assertPageUrl,
  clampExtractChars,
  clampFillChars,
  clampScrollDelta,
  isAllowedPageNavigation,
  prioritizePageCandidates,
  readAxCandidate,
  resolveFindMaxResults,
  resolveObserveMaxElements,
  resolveViewport,
  resolveWaitTimeout,
} from '../services/page-policy'
import { buildPageFileUrl, registerPageDirectory, resolveLocalPageFile } from '../services/page-local'
import { installPageProtocol } from './electron-page-protocol'
import {
  CLEAR_ANNOTATION_SCRIPT,
  PICKER_CANCEL_SCRIPT,
  PICKER_SCRIPT,
  buildAnnotationsScript,
  normalizePickedElement,
  pickTimeoutError,
} from '../services/page-picker'

const CDP_TIMEOUT_MS = 8_000
const OBSERVE_TIMEOUT_MS = 5_000
const LOAD_TIMEOUT_MS = 20_000
const SCREENSHOT_TIMEOUT_MS = 10_000
const IDLE_TTL_MS = 30 * 60 * 1000
const MAX_PAGES = 4
/** 单会话最多几个标签；超出回收最久未用的。 */
const MAX_TABS_PER_SESSION = 5

/** 平台差异：macOS 用 Meta 做全选，其余用 Ctrl。 */
const SELECT_ALL_MODIFIER = process.platform === 'darwin' ? 4 : 2

const CHROME_LIKE_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

interface RefEntry {
  backendNodeId: number
  generation: number
  label: string
  editable: boolean
}

interface PageRecord {
  pageId: string
  sessionId: string
  view: WebContentsView
  /** 已挂到主窗口时记下宿主，卸载时要用它摘除。 */
  attachedTo: BrowserWindow | null
  /** 最近接受的布局 revision；旧布局晚到时直接丢弃。 */
  lastRevision: number
  /** 最近一次加载失败的原因；地址栏重试成功后清空。 */
  lastError: string | null
  /**
   * 最近一次接受的布局。
   *
   * 重建视图（加载失败后换干净的 WebContents）会把视图摘掉，而渲染层只在
   * 尺寸/浮层变化时才会再发布 —— 不记住这份布局，面板就会一直黑着。
   */
  lastLayout: PageViewLayout | null
  /** 最近一次有效布局（含 zoom 换算后的坐标），重新挂载时复用它。 */
  lastBounds: { x: number; y: number; width: number; height: number } | null
  generation: number
  refs: Map<string, RefEntry>
  url: string
  title: string
  loading: boolean
  /** 文档导航序号：任何 will-navigate / did-navigate / in-page 路由都会递增。 */
  navSeq: number
  /** 上一次快照里的元素身份（不含 ref），用于报告操作前后的元素变化。 */
  lastElements: PageElementIdentity[]
  viewport: PageViewport
  /** 串行队列：CDP 命令不能交错。 */
  queue: Promise<unknown>
  createdAt: number
  lastUsedAt: number
}

/** CDP 的 `sendCommand` 在页面卡死时可能永不 settle，超时只保证调用方能继续。 */
function withTimeout<T>(task: () => Promise<T>, label: string, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(describeError('PAGE_TIMEOUT', label)))
    }, timeoutMs)
    void task().then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * 布局代际判断：只有严格更新的 revision 才被接受。
 *
 * 渲染层在折叠、切 Tab、拖分隔条时会连续发布多条布局，主进程收到的顺序
 * 不保证与发布顺序一致；用「只接受更大 revision」把晚到的旧布局挡掉。
 */
export function isNewLayoutRevision(revision: number, previous: number): boolean {
  return Number.isSafeInteger(revision) && revision > previous
}

/** 从 PNG 的 IHDR 读尺寸；CDP 截图只回 base64，没有尺寸字段。 */
export function pngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null
  // 8 字节签名 + 4 字节长度 + "IHDR"
  if (buffer.readUInt32BE(12) !== 0x49484452) return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (width <= 0 || height <= 0) return null
  return { width, height }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function jsString(value: string): string {
  return JSON.stringify(value)
}

/** 默认读取的计算样式属性；够回答「间距/字号/颜色/布局对不对」。 */
const DEFAULT_STYLE_PROPERTIES = [
  'display',
  'position',
  'color',
  'background-color',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'margin',
  'padding',
  'border',
  'border-radius',
  'width',
  'height',
  'flex-direction',
  'justify-content',
  'align-items',
  'gap',
  'z-index',
  'overflow',
]

/** 导航键 → CDP 需要的 code / windowsVirtualKeyCode；只传 key 不会触发默认行为。 */
const KEY_TABLE: Record<string, { code: string; windowsVirtualKeyCode: number }> = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13 },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  Home: { code: 'Home', windowsVirtualKeyCode: 36 },
  End: { code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { code: 'PageDown', windowsVirtualKeyCode: 34 },
  Space: { code: 'Space', windowsVirtualKeyCode: 32 },
}

/**
 * 一个会话的页面集合。
 *
 * 标签是会话内的：切到别的会话就看不到这里的页面（用户报过「点不同会话
 * 页面都是同一个」）。队列也放在会话级 —— 同一会话的不同标签之间同样不能
 * 让 CDP 命令交错。
 */
interface SessionPages {
  sessionId: string
  tabs: Map<string, PageRecord>
  activePageId: string
  queue: Promise<unknown>
}

export class PageSessionService {
  private readonly sessions = new Map<string, SessionPages>()
  /** 每个会话的页面聚焦信号；page_open 成功后递增。 */
  private readonly focusTokens = new Map<string, number>()
  private disposed = false

  /**
   * 截图落盘回调：把 PNG 写进会话生成目录，返回相对路径。
   * 由宿主注入（依赖 attachmentService），page-session 不反向依赖它；
   * 未注入时截图仍返回 base64 给模型，只是用户界面没有可点开的文件。
   */
  private screenshotSaver: ((sessionId: string, png: Buffer) => string) | null = null

  /**
   * 主窗口访问器。页面视图要挂到它上面才能被用户看见；拿不到就退化为
   * 不挂载的隐藏页面（Agent 的观察与截图不受影响）。
   */
  private ownerWindow: (() => BrowserWindow | null) | null = null

  /** 状态变化订阅（渲染层的地址栏与 Tab 标签用）。 */
  private stateListener: ((state: PageViewState) => void) | null = null

  setScreenshotSaver(saver: (sessionId: string, png: Buffer) => string): void {
    this.screenshotSaver = saver
  }

  setOwnerWindowAccessor(accessor: () => BrowserWindow | null): void {
    this.ownerWindow = accessor
  }

  setStateListener(listener: (state: PageViewState) => void): void {
    this.stateListener = listener
  }

  /** 会话的标签集合（可能不存在）。 */
  private sessionOf(sessionId: string): SessionPages | undefined {
    return this.sessions.get(sessionId)
  }

  /** 会话的激活标签记录；不存在或已销毁返回 null。 */
  private activeOf(sessionId: string): PageRecord | null {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    const record = session.tabs.get(session.activePageId)
    if (!record || record.view.webContents.isDestroyed()) return null
    return record
  }

  /** 打开页面：同一会话里每次打开是一个新标签；地址已开则切过去。 */
  async open(sessionId: string, input: PageOpenInput): Promise<PageOpenResult> {
    this.assertAlive()
    if (Boolean(input.url) === Boolean(input.path)) {
      throw new Error('page_open 需要 url 或 path 之一，且只能传一个。')
    }
    // 本地路径：授权已在 runtime 侧校验（WorkspaceGrant），这里只负责
    // 解析成 HTML 文件并注册一次性目录 token；加载走 nioma-page://。
    const url = input.path
      ? this.openLocalPage(input.path)
      : assertPageUrl(input.url ?? '')
    const viewport = resolveViewport(input.viewport)

    // 同一地址已经开着就切过去，不重复开标签（用户和 Agent 都会重复 page_open）。
    const session = this.sessions.get(sessionId)
    const existingTab = session
      ? [...session.tabs.values()].find((tab) => tab.url === url && !tab.view.webContents.isDestroyed())
      : undefined
    if (session && existingTab) {
      session.activePageId = existingTab.pageId
      this.bumpFocusToken(sessionId)
      this.emitState(sessionId)
      return this.run(existingTab, () => this.openResult(existingTab, true))
    }

    const record = this.createRecord(sessionId, viewport)
    if (!session) {
      this.sessions.set(sessionId, {
        sessionId,
        tabs: new Map([[record.pageId, record]]),
        activePageId: record.pageId,
        queue: Promise.resolve(),
      })
    } else {
      session.tabs.set(record.pageId, record)
      session.activePageId = record.pageId
      this.pruneTabs(session)
    }
    try {
      await this.load(record, url)
    } catch (error) {
      // 加载失败**不销毁页面**：开发服务器可能还没起来，用户只要在地址栏回车
      // 就能重试。早先直接销毁，表现为「浏览器打开又自己关了」，且没有入口重开。
      record.lastError = error instanceof Error ? error.message : String(error)
      // 换一个干净的 WebContents：失败导航的 did-fail-load 会晚到，
      // 被下一次重试的监听器收到，导致「明明成功了却报连接被拒」。
      this.recreateView(record)
      this.emitState(sessionId)
      throw error
    }
    record.lastError = null
    this.bumpFocusToken(sessionId)
    this.emitState(sessionId)
    return this.run(record, () => this.openResult(record, false))
  }

  /** page_open 的返回：状态 + 打开后立即采集的轻量摘要（ref 属于返回代际）。 */
  private async openResult(record: PageRecord, reusedTab: boolean): Promise<PageOpenResult> {
    const summary = await this.buildSummary(record)
    return {
      pageId: record.pageId,
      url: summary.url,
      title: summary.title,
      generation: summary.generation,
      loading: summary.loading,
      summary,
      reusedTab,
    }
  }

  private bumpFocusToken(sessionId: string): number {
    const next = (this.focusTokens.get(sessionId) ?? 0) + 1
    this.focusTokens.set(sessionId, next)
    return next
  }

  /** 本地页面 → token URL；解析失败时不应留下半个窗口。 */
  private openLocalPage(path: string): string {
    const { htmlPath, directory } = resolveLocalPageFile(path)
    const directoryUrl = registerPageDirectory(directory)
    return buildPageFileUrl(directoryUrl, htmlPath)
  }

  async observe(sessionId: string, maxElements?: number): Promise<PageObservation> {
    const record = this.require(sessionId)
    const limit = resolveObserveMaxElements(maxElements)
    return this.run(record, async () => this.snapshot(record, limit))
  }

  /**
   * 采集一次观察：递增代际、重建 ref 表，并记住本轮元素身份用于差异比较。
   * 所有观察/摘要都走这里，ref 与代际语义只在这一处产生。
   */
  private async snapshot(record: PageRecord, limit: number): Promise<PageObservation> {
    const depth = limit > PAGE_LIMITS.observeElements ? 16 : 8
    const response = await this.cdp<{ nodes?: unknown }>(
      record,
      'Accessibility.getFullAXTree',
      { depth },
      OBSERVE_TIMEOUT_MS,
    )
    const candidates = []
    for (const node of Array.isArray(response.nodes) ? response.nodes : []) {
      const candidate = readAxCandidate(node)
      if (candidate) candidates.push(candidate)
    }

    const { selected, counts } = prioritizePageCandidates(candidates, limit)
    record.generation += 1
    record.refs.clear()

    const elements: PageElement[] = selected.map((candidate, index) => {
      const ref = `r${record.generation}-${index + 1}`
      record.refs.set(ref, {
        backendNodeId: candidate.backendNodeId,
        generation: record.generation,
        label: candidate.name ? `${candidate.role}「${candidate.name.slice(0, 80)}」` : candidate.role,
        editable: candidate.editable,
      })
      return candidate.editable
        ? { ref, role: candidate.role, name: candidate.name, editable: true }
        : { ref, role: candidate.role, name: candidate.name }
    })

    this.syncState(record)
    record.lastElements = elements.map((element) => ({ role: element.role, name: element.name }))
    return {
      pageId: record.pageId,
      url: record.url,
      title: record.title,
      generation: record.generation,
      elements,
      truncated: counts.candidates > elements.length,
      counts,
    }
  }

  /**
   * 轻量页面摘要：有界元素 + 有界可见文本。
   *
   * 注意：摘要内部会做一次观察，因此会把代际推进到新值；返回的 ref 与新代际一致。
   * 调用方拿到摘要后应使用摘要里的 generation，而不是观察前的值。
   */
  private async buildSummary(
    record: PageRecord,
    maxElements: number = PAGE_SUMMARY_LIMITS.elements,
  ): Promise<PageSummary> {
    const observation = await this.snapshot(
      record,
      Math.max(1, Math.min(maxElements, PAGE_SUMMARY_LIMITS.elements)),
    )
    let raw = ''
    try {
      raw = await this.evaluate<string>(
        record,
        '(() => (document.body && typeof document.body.innerText === "string") ? document.body.innerText : "")()',
        OBSERVE_TIMEOUT_MS,
      )
    } catch {
      raw = ''
    }
    const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
    const textTruncated = text.length > PAGE_SUMMARY_LIMITS.textChars
    const clipped = textTruncated ? text.slice(0, PAGE_SUMMARY_LIMITS.textChars) : text
    const elements = observation.elements.map((element) =>
      element.name.length > PAGE_SUMMARY_LIMITS.nameChars
        ? { ...element, name: `${element.name.slice(0, PAGE_SUMMARY_LIMITS.nameChars)}…` }
        : element,
    )
    const notes: string[] = []
    if (observation.truncated) notes.push('元素列表已截断，找具体元素用 page_find 或 page_observe')
    if (textTruncated) notes.push('可见文本已截断，完整内容用 page_extract')
    return {
      pageId: observation.pageId,
      url: observation.url,
      title: observation.title,
      generation: observation.generation,
      loading: record.loading,
      elements,
      truncated: observation.truncated,
      counts: observation.counts,
      text: clipped,
      textTruncated,
      textLength: text.length,
      ...(notes.length > 0 ? { note: notes.join('；') } : {}),
    }
  }

  /** 操作后等待界面稳定：加载事件与同步 DOM 更新落地（有界，不无限等待）。 */
  private async settleAfterAction(record: PageRecord): Promise<void> {
    if (record.loading) {
      await new Promise<void>((resolve) => {
        const contents = record.view.webContents
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          contents.removeListener('did-stop-loading', finish)
          resolve()
        }
        const timer = setTimeout(finish, PAGE_SUMMARY_LIMITS.settleMs)
        contents.once('did-stop-loading', finish)
        if (contents.isDestroyed()) finish()
      })
      return
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
  }

  /** 页面是否仍在异步处理：加载中 / readyState 未完成 / aria-busy / progressbar。 */
  private async detectPending(record: PageRecord): Promise<boolean> {
    if (record.loading) return true
    try {
      const busy = await this.evaluate<boolean>(
        record,
        `(() => {
          if (document.readyState !== 'complete') return true;
          if (document.querySelector('[aria-busy="true"], [role="progressbar"]')) return true;
          return false;
        })()`,
        OBSERVE_TIMEOUT_MS,
      )
      return busy === true
    } catch {
      return true
    }
  }

  /** 对比操作前后的元素身份（多重集合），用于报告新增/消失的重要元素。 */
  private diffElements(
    before: PageElementIdentity[],
    after: PageElementIdentity[],
    limit = 20,
  ): { added: PageElementIdentity[]; removed: PageElementIdentity[]; truncated: boolean } {
    const keyOf = (item: PageElementIdentity): string => `${item.role}\u0000${item.name}`
    const beforeCounts = new Map<string, number>()
    for (const item of before) beforeCounts.set(keyOf(item), (beforeCounts.get(keyOf(item)) ?? 0) + 1)
    const added: PageElementIdentity[] = []
    let addedTotal = 0
    const afterCounts = new Map<string, number>()
    for (const item of after) {
      const key = keyOf(item)
      const seen = (afterCounts.get(key) ?? 0) + 1
      afterCounts.set(key, seen)
      if (seen > (beforeCounts.get(key) ?? 0)) {
        addedTotal += 1
        if (added.length < limit) added.push(item)
      }
    }
    const removed: PageElementIdentity[] = []
    let removedTotal = 0
    const beforeSeen = new Map<string, number>()
    for (const item of before) {
      const key = keyOf(item)
      const seen = (beforeSeen.get(key) ?? 0) + 1
      beforeSeen.set(key, seen)
      if (seen > (afterCounts.get(key) ?? 0)) {
        removedTotal += 1
        if (removed.length < limit) removed.push(item)
      }
    }
    return { added, removed, truncated: addedTotal > limit || removedTotal > limit }
  }

  async find(sessionId: string, query: PageFindQuery): Promise<PageObservation> {
    const record = this.require(sessionId)
    const role = query.role?.trim().toLowerCase() ?? ''
    const name = query.name?.trim().toLowerCase() ?? ''
    if (!role && !name) throw new Error('语义定位至少需要 role 或 name。')
    const maxResults = resolveFindMaxResults(query.maxResults)

    return this.run(record, async () => {
      const response = await this.cdp<{ nodes?: unknown }>(
        record,
        'Accessibility.getFullAXTree',
        { depth: 16 },
        OBSERVE_TIMEOUT_MS,
      )
      const matched = []
      for (const node of Array.isArray(response.nodes) ? response.nodes : []) {
        const candidate = readAxCandidate(node)
        if (!candidate) continue
        if (role && candidate.role !== role) continue
        if (name) {
          const haystack = candidate.name.toLowerCase()
          if (query.exact ? haystack !== name : !haystack.includes(name)) continue
        }
        matched.push(candidate)
        if (matched.length >= maxResults) break
      }

      record.generation += 1
      record.refs.clear()
      const elements: PageElement[] = matched.map((candidate, index) => {
        const ref = `r${record.generation}-${index + 1}`
        record.refs.set(ref, {
          backendNodeId: candidate.backendNodeId,
          generation: record.generation,
          label: candidate.name ? `${candidate.role}「${candidate.name.slice(0, 80)}」` : candidate.role,
          editable: candidate.editable,
        })
        return candidate.editable
          ? { ref, role: candidate.role, name: candidate.name, editable: true }
          : { ref, role: candidate.role, name: candidate.name }
      })

      this.syncState(record)
      return {
        pageId: record.pageId,
        url: record.url,
        title: record.title,
        generation: record.generation,
        elements,
        truncated: matched.length >= maxResults,
        counts: { candidates: matched.length, interactive: elements.length, context: 0 },
      }
    })
  }

  async act(sessionId: string, input: PageActInput): Promise<PageActResult> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
      const generationBefore = record.generation
      const urlBefore = record.url
      const navSeqBefore = record.navSeq
      const previous = [...record.lastElements]
      switch (input.action) {
        case 'click':
          await this.click(record, input)
          break
        case 'hover':
          await this.hover(record, input)
          break
        case 'fill':
          await this.fill(record, input)
          break
        case 'press':
          await this.press(record, input)
          break
        case 'scroll':
          await this.scroll(record, input)
          break
        case 'select':
          await this.select(record, input)
          break
      }
      await this.settleAfterAction(record)
      const pending = await this.detectPending(record)
      const summary = await this.buildSummary(record)
      const change: PageStateChange = {
        navigated: record.navSeq !== navSeqBefore || summary.url !== urlBefore,
        ...this.diffElements(previous, record.lastElements),
      }
      this.syncState(record)
      return {
        pageId: record.pageId,
        url: summary.url,
        title: summary.title,
        generation: summary.generation,
        loading: summary.loading,
        action: input.action,
        generationBefore,
        change,
        summary,
        pending,
      }
    })
  }

  async extract(sessionId: string, input: PageExtractInput): Promise<PageExtractResult> {
    const record = this.require(sessionId)
    const selector = input.selector?.trim() || 'body'
    const maxChars = clampExtractChars(input.maxChars)

    return this.run(record, async () => {
      const baseline = { generation: record.generation, url: record.url }
      let result: PageExtractResult
      if (input.mode === 'box') {
        const box = await this.evaluate<PageBox | null>(record, `(() => {
          const el = document.querySelector(${jsString(selector)});
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
        })()`)
        if (!box) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
        result = { pageId: record.pageId, url: record.url, mode: 'box', selector, box }
      } else if (input.mode === 'style') {
        const properties = (input.properties ?? DEFAULT_STYLE_PROPERTIES)
          .map((property) => property.trim())
          .filter(Boolean)
        const propertiesLiteral = `[${properties.map(jsString).join(',')}]`
        const styles = await this.evaluate<Record<string, string> | null>(record, `(() => {
          const el = document.querySelector(${jsString(selector)});
          if (!el) return null;
          const computed = getComputedStyle(el);
          const out = {};
          for (const property of ${propertiesLiteral}) {
            out[property] = computed.getPropertyValue(property);
          }
          return out;
        })()`)
        if (!styles) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
        result = { pageId: record.pageId, url: record.url, mode: 'style', selector, styles }
      } else {
        const raw = input.mode === 'markdown'
          ? await this.evaluate<string | null>(record, markdownExpression(selector))
          : await this.evaluate<string | null>(record, `(() => {
              const el = document.querySelector(${jsString(selector)});
              return el ? el.innerText : null;
            })()`)
        if (raw === null) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
        const truncated = raw.length > maxChars
        result = {
          pageId: record.pageId,
          url: record.url,
          mode: input.mode,
          selector,
          text: truncated ? raw.slice(0, maxChars) : raw,
          truncated,
        }
      }
      const withGeneration: PageExtractResult = { ...result, generation: baseline.generation }
      if (input.screenshot !== true) {
        return { ...withGeneration, consistency: 'screenshot_not_requested' }
      }
      return this.attachScreenshot(record, withGeneration, sessionId, baseline)
    })
  }

  /**
   * 同一次调用里附带截图：只在页面状态与提取内容一致时返回截图。
   * 截图失败时保留已提取的文本，并给出可读原因（部分成功）。
   */
  private async attachScreenshot(
    record: PageRecord,
    result: PageExtractResult,
    sessionId: string,
    baseline: { generation: number; url: string },
  ): Promise<PageExtractResult> {
    const deadline = Date.now() + PAGE_SUMMARY_LIMITS.screenshotReadyMs
    while (record.loading && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 60))
    }
    const stillLoading = record.loading
    const stillBusy = !stillLoading && (await this.detectPending(record))
    if (stillLoading || stillBusy) {
      return {
        ...result,
        consistency: 'skipped_loading',
        screenshotError: stillLoading
          ? '页面仍在加载，未截取画面（加载中的截图不作为最终结果）；等待加载完成后可重试'
          : '页面仍在异步处理中（加载态/进度条），未截取画面；请用 page_wait 等待结果出现后再截图',
      }
    }
    try {
      const buffer = await this.capturePng(record)
      const size = pngSize(buffer)
      if (!size) throw new Error(describeError('PAGE_SCREENSHOT_EMPTY'))
      if (buffer.byteLength > PAGE_LIMITS.screenshotBytes) {
        throw new Error(
          describeError(
            'PAGE_OUTPUT_TOO_LARGE',
            `截图 ${Math.round(buffer.byteLength / 1024)}KB 超过上限，请缩小视口或只用文本结果`,
          ),
        )
      }
      const consistent =
        record.generation === baseline.generation &&
        record.url === baseline.url &&
        result.url === baseline.url
      if (!consistent) {
        return {
          ...result,
          consistency: 'state_changed',
          screenshotError: '截图期间页面状态发生变化，未采用该截图；文本结果仍然有效，可重新提取',
        }
      }
      const file = this.screenshotSaver?.(sessionId, buffer)
      const shot: PageScreenshotResult = {
        pageId: record.pageId,
        url: record.url,
        mimeType: 'image/png',
        base64: buffer.toString('base64'),
        bytes: buffer.byteLength,
        width: size.width,
        height: size.height,
        ...(file ? { file } : {}),
      }
      return { ...result, screenshot: shot, consistency: 'same_state' }
    } catch (error) {
      return {
        ...result,
        consistency: 'screenshot_failed',
        screenshotError: `截图失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  async screenshot(sessionId: string): Promise<PageScreenshotResult> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
      const buffer = await this.capturePng(record)
      const size = pngSize(buffer)
      if (!size) throw new Error(describeError('PAGE_SCREENSHOT_EMPTY'))
      const { width, height } = size
      if (buffer.byteLength > PAGE_LIMITS.screenshotBytes) {
        throw new Error(
          describeError(
            'PAGE_OUTPUT_TOO_LARGE',
            `截图 ${Math.round(buffer.byteLength / 1024)}KB 超过上限，请缩小视口或改用 page_extract`,
          ),
        )
      }
      // 同时落盘到会话生成目录：模型拿 base64，用户在生成文件面板看图。
      const file = this.screenshotSaver?.(sessionId, buffer)
      return {
        pageId: record.pageId,
        url: record.url,
        mimeType: 'image/png',
        base64: buffer.toString('base64'),
        bytes: buffer.byteLength,
        width,
        height,
        ...(file ? { file } : {}),
      }
    })
  }

  async waitFor(sessionId: string, condition: PageWaitCondition, timeoutMs?: number): Promise<PageWaitResult> {
    const record = this.require(sessionId)
    const limit = resolveWaitTimeout(timeoutMs)
    if (!condition.value.trim()) throw new Error('等待条件不能为空。')

    return this.run(record, async () => {
      const startedAt = Date.now()
      const expression = waitExpression(condition)
      while (Date.now() - startedAt <= limit) {
        const matched = await this.evaluate<boolean>(record, expression)
        if (matched === true) {
          const evidence = await this.waitEvidence(record, condition)
          const summary = await this.buildSummary(record)
          return {
            pageId: record.pageId,
            url: summary.url,
            matched: true,
            waitedMs: Date.now() - startedAt,
            condition,
            generation: summary.generation,
            loading: summary.loading,
            evidence,
            summary,
            timedOut: false,
          }
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250))
      }
      const waitedMs = Date.now() - startedAt
      let evidence = ''
      try {
        const raw = await this.evaluate<string>(
          record,
          '(() => (document.body && document.body.innerText) ? document.body.innerText.replace(/\\s+/g, " ").trim() : "")()',
          OBSERVE_TIMEOUT_MS,
        )
        evidence = typeof raw === 'string' ? raw.slice(0, 200) : ''
      } catch {
        evidence = ''
      }
      this.syncState(record)
      return {
        pageId: record.pageId,
        url: record.url,
        matched: false,
        waitedMs,
        condition,
        generation: record.generation,
        loading: record.loading,
        evidence,
        timedOut: true,
        error: `等待 ${limit}ms 后条件「${condition.value}」仍未满足`,
      }
    })
  }

  /** 满足等待条件的证据（命中文本片段 / 当前地址 / 命中元素描述），有界。 */
  private async waitEvidence(record: PageRecord, condition: PageWaitCondition): Promise<string> {
    try {
      if (condition.kind === 'url') {
        return `当前地址 ${record.url} 包含「${condition.value}」`
      }
      if (condition.kind === 'text') {
        const raw = await this.evaluate<string>(
          record,
          '(() => (document.body && document.body.innerText) ? document.body.innerText.replace(/\\s+/g, " ").trim() : "")()',
          OBSERVE_TIMEOUT_MS,
        )
        const text = typeof raw === 'string' ? raw : ''
        const index = text.indexOf(condition.value)
        if (index < 0) return `页面可见文本包含「${condition.value}」`
        const from = Math.max(0, index - 60)
        const to = Math.min(text.length, index + condition.value.length + 60)
        return `命中文本：…${text.slice(from, to)}…`
      }
      const descriptor = await this.evaluate<string>(
        record,
        `(() => {
          const el = document.querySelector(${jsString(condition.value)});
          if (!el) return '';
          const text = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
          return el.tagName.toLowerCase() + (text ? '：' + text : '');
        })()`,
        OBSERVE_TIMEOUT_MS,
      )
      return descriptor ? `选择器命中元素 ${descriptor}` : `选择器 ${condition.value} 已命中`
    } catch {
      return `条件「${condition.value}」已满足`
    }
  }

  async evaluateScript(sessionId: string, script: string): Promise<{ pageId: string; url: string; result: unknown }> {
    const record = this.require(sessionId)
    if (script.length > PAGE_LIMITS.scriptChars) {
      throw new Error(describeError('PAGE_OUTPUT_TOO_LARGE', `脚本长度上限 ${PAGE_LIMITS.scriptChars}`))
    }
    return this.run(record, async () => {
      const result = await this.evaluate<unknown>(record, `(() => { ${script} })()`, PAGE_LIMITS.scriptChars)
      return { pageId: record.pageId, url: record.url, result }
    })
  }

  /**
   * 把页面视图贴到渲染层挖好的矩形上（或隐藏）。
   *
   * revision 由渲染层全局单调递增：折叠、切 Tab、拖分隔条都会连续发布，
   * 晚到的旧布局必须忽略，否则视图会停在上一处位置。zoomFactor 要乘回去，
   * 因为原生视图用的是设备像素，而渲染层量的是 CSS 像素。
   */
  applyLayout(layout: PageViewLayout): void {
    const session = this.sessions.get(layout.sessionId)
    if (!session) return
    // 布局带 pageId 时贴那个标签；否则贴激活标签。同一时刻只允许一个标签可见。
    const targetId = layout.pageId ?? session.activePageId
    const record = session.tabs.get(targetId)
    if (!record) return
    // revision 守卫必须先于「摘掉其他视图」：stale 布局（晚到的旧发布）不该
    // 触发任何副作用，否则会出现「先全部摘掉再丢弃，页面区域空白」。
    if (!isNewLayoutRevision(layout.revision, record.lastRevision)) return
    record.lastRevision = layout.revision
    record.lastLayout = layout

    if (layout.visible) {
      // 同一时刻只允许一个原生视图：先把**所有**会话的所有标签摘掉，再贴目标。
      // 只摘同会话的其他标签不够 —— 快速切 Tab / 切会话时，另一个会话的视图
      // 可能还挂在窗口上，表现为「页面盖住了别的面板」。
      for (const other of this.sessions.values()) {
        for (const tab of other.tabs.values()) {
          if (other.sessionId === session.sessionId && tab.pageId === targetId) continue
          this.detachView(tab)
        }
      }
    }

    if (!layout.visible) {
      this.detachView(record)
      return
    }
    const owner = this.ownerWindow?.() ?? null
    if (!owner || owner.isDestroyed()) {
      this.detachView(record)
      return
    }

    const zoom = owner.webContents.getZoomFactor() || 1
    const bounds = {
      x: Math.round(layout.bounds.x * zoom),
      y: Math.round(layout.bounds.y * zoom),
      width: Math.round(layout.bounds.width * zoom),
      height: Math.round(layout.bounds.height * zoom),
    }
    // 太小的矩形没有意义，挂上去只会闪一下。
    if (bounds.width < 8 || bounds.height < 8) {
      this.detachView(record)
      return
    }

    record.lastBounds = bounds
    if (record.attachedTo !== owner) {
      this.detachView(record)
      try {
        owner.contentView.addChildView(record.view)
        record.attachedTo = owner
      } catch {
        record.attachedTo = null
        return
      }
    }
    try {
      record.view.setBounds(bounds)
      record.view.setVisible(true)
    } catch {
      this.detachView(record)
    }
  }

  /** 当前页面状态；渲染层挂载面板时先拉一次，避免空白到第一帧之间没有信息。 */
  currentState(sessionId: string): PageViewState | null {
    const record = this.activeOf(sessionId)
    if (!record) return null
    this.syncState(record)
    return this.buildState(sessionId, record)
  }

  /** 组装对外状态：激活标签的摘要 + 全部标签列表。 */
  private buildState(sessionId: string, record: PageRecord): PageViewState {
    const session = this.sessions.get(sessionId)
    const tabs = session
      ? [...session.tabs.values()].map((tab) => ({
          pageId: tab.pageId,
          title: tab.title || tab.url || '新标签页',
          url: tab.url,
          loading: tab.loading,
          active: tab.pageId === record.pageId,
        }))
      : []
    const history = record.view.webContents.navigationHistory
    return {
      sessionId,
      activePageId: record.pageId,
      tabs,
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      url: record.url,
      title: record.title,
      loading: record.loading,
      open: true,
      error: record.lastError,
      focusToken: this.focusTokens.get(sessionId) ?? 0,
    }
  }

  /**
   * 用户在地址栏里导航。
   *
   * 与 `page_open` 的区别只是入口：地址栏由用户操作，因此不需要 Agent 工具链；
   * 但 URL 校验必须一模一样（复用 `assertPageUrl`），不能因为「是用户输入的」
   * 就放宽到 file:// 或 javascript:。
   *
   * 没有打开页面时按「新建」处理 —— 否则用户清空面板后就没法再打开任何东西。
   */
  async navigate(sessionId: string, input: string): Promise<PageState> {
    const url = assertPageUrl(input)
    const existing = this.activeOf(sessionId)
    if (!existing) {
      return this.open(sessionId, { url })
    }
    return this.run(existing, async () => {
      try {
        await this.load(existing, url)
        // 成功就把上一次的失败原因清掉，否则面板会一直挂着旧错误。
        existing.lastError = null
      } catch (error) {
        existing.lastError = error instanceof Error ? error.message : String(error)
        this.recreateView(existing)
        this.emitState(sessionId)
        throw error
      }
      // load() 不推状态（它也被 open 内部使用），这里补一次：地址栏导航后
      // 渲染层的标题/加载态要跟着变，否则用户看到的是旧地址。
      this.emitState(sessionId)
      return this.state(existing)
    })
  }

  /** 后退 / 前进：走 WebContents 自己的历史栈。 */
  async goBack(sessionId: string): Promise<PageState> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
      if (record.view.webContents.navigationHistory.canGoBack()) record.view.webContents.navigationHistory.goBack()
      return this.state(record)
    })
  }

  async goForward(sessionId: string): Promise<PageState> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
      if (record.view.webContents.navigationHistory.canGoForward()) record.view.webContents.navigationHistory.goForward()
      return this.state(record)
    })
  }

  /**
   * 新建空白标签（工具栏的「+」）。
   *
   * 不导航到任何地址：用户接着在地址栏里输入。`about:blank` 是唯一允许的
   * 非 http(s) 地址，这里只作为内部空白页使用，不经过 assertPageUrl。
   */
  async newTab(sessionId: string): Promise<PageViewState> {
    this.assertAlive()
    const record = this.createRecord(sessionId, resolveViewport())
    const session = this.sessions.get(sessionId)
    if (!session) {
      this.sessions.set(sessionId, {
        sessionId,
        tabs: new Map([[record.pageId, record]]),
        activePageId: record.pageId,
        queue: Promise.resolve(),
      })
    } else {
      session.tabs.set(record.pageId, record)
      session.activePageId = record.pageId
      this.pruneTabs(session)
    }
    await this.load(record, 'about:blank').catch(() => undefined)
    this.emitState(sessionId)
    const state = this.currentState(sessionId)
    if (!state) throw new Error(describeError('PAGE_NOT_OPEN'))
    return state
  }

  /** 刷新当前页面（地址栏右侧的刷新按钮）。 */
  async reload(sessionId: string): Promise<PageState> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
      record.view.webContents.reload()
      return this.state(record)
    })
  }

  /**
   * 进入拾取模式，等用户在页面上点一个元素。
   *
   * 页面里注入覆盖层（`pointer-events: none`，否则选不到底下的元素），
   * 点选后把元素事实回传；Esc 或 `cancelPick` 返回 null。
   *
   * 为什么不用 CDP 的 elementFromPoint：拾取需要"用户点哪就是哪"的语义，
   * 而且要用到页面内的 React fiber 与样式表，只能在页面上下文里跑。
   */
  async pick(sessionId: string, timeoutMs = 120_000): Promise<PickedElement | null> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
      const contents = record.view.webContents
      if (contents.isDestroyed()) throw new Error(describeError('PAGE_NOT_OPEN'))
      // 页面卡死或用户始终不点时，不能把 IPC 永久挂住。
      const raw = await Promise.race([
        contents.executeJavaScript(PICKER_SCRIPT, true) as Promise<unknown>,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(pickTimeoutError()), timeoutMs)
        }),
      ])
      if (raw === null || raw === undefined) return null
      return normalizePickedElement(raw)
    })
  }

  /**
   * 按渲染层的草稿列表整体重绘标注。
   *
   * 标注集合 = 草稿列表，所以删除某一条时序号自动重排；传空数组即清除。
   */
  async setAnnotations(
    sessionId: string,
    items: ReadonlyArray<{ selector: string; label: string; note?: string }>,
  ): Promise<number> {
    const record = this.activeOf(sessionId)
    if (!record) return 0
    try {
      const count = await record.view.webContents.executeJavaScript(
        buildAnnotationsScript(items),
        true,
      )
      return typeof count === 'number' ? count : 0
    } catch {
      return 0
    }
  }

  /** 清除页面上的元素标注。 */
  async clearAnnotation(sessionId: string): Promise<boolean> {
    return (await this.setAnnotations(sessionId, [])) === 0
  }

  /** 退出拾取模式（用户切 Tab、关面板或按 Esc）。 */
  async cancelPick(sessionId: string): Promise<boolean> {
    const record = this.activeOf(sessionId)
    if (!record) return false
    try {
      await record.view.webContents.executeJavaScript(PICKER_CANCEL_SCRIPT, true)
      return true
    } catch {
      return false
    }
  }

  /** 关闭指定标签（默认激活标签）；关掉最后一个标签时会话条目一并清掉。 */
  async close(sessionId: string, pageId?: string): Promise<{ closed: boolean }> {
    const session = this.sessions.get(sessionId)
    if (!session) return { closed: false }
    const targetId = pageId ?? session.activePageId
    const record = session.tabs.get(targetId)
    if (!record) return { closed: false }
    this.destroyTab(session, targetId)
    this.emitState(sessionId)
    return { closed: true }
  }

  /** 应用退出与会话删除时调用；不抛错，销毁路径不能反过来打断退出流程。 */
  disposeAll(): void {
    this.disposed = true
    for (const sessionId of [...this.sessions.keys()]) this.destroyExisting(sessionId)
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error('页面服务已停止。')
  }

  /**
   * 建一个新的页面视图并绑定事件。
   *
   * 单独抽出来是因为「加载失败后要换一个干净的 WebContents」：失败导航的
   * `did-fail-load` 会晚到，被下一次尝试的监听器收到，表现为「明明加载成功了
   * 却报 ERR_CONNECTION_REFUSED」。换新视图比在同一视图上做事件去重可靠。
   */
  private buildView(record: PageRecord): WebContentsView {
    const view = new WebContentsView({
      webPreferences: {
        partition: `persist:page-${record.sessionId}`,
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
        // 页面可能长时间不挂载（用户切走了），降频会让截图与观察拿到旧帧。
        backgroundThrottling: false,
      },
    })
    const contents = view.webContents
    contents.setUserAgent(CHROME_LIKE_UA)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // 本地页面走 nioma-page://；token 表在主进程内存里，未注册的 token 请求 404。
    installPageProtocol(contents.session)
    // 权限一律拒绝；分区是会话私有的，不会波及主窗口。
    contents.session.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false)
    })
    // 视图本身不承载窗口语义：未挂载时给一个默认尺寸，挂载后由布局覆盖。
    view.setBounds({ x: 0, y: 0, width: record.viewport.width, height: record.viewport.height })
    this.wireContents(record, contents)
    return view
  }

  /** 加载失败后换一个干净的视图：旧的 WebContents 可能还在派发失败的导航事件。 */
  private recreateView(record: PageRecord): void {
    const previous = record.view
    this.detachView(record)
    record.attachedTo = null
    record.lastBounds = null
    record.lastRevision = 0
    try {
      if (!previous.webContents.isDestroyed()) {
        if (previous.webContents.debugger.isAttached()) previous.webContents.debugger.detach()
        previous.webContents.close()
      }
    } catch {
      // 旧视图已在销毁流程里，忽略。
    }
    record.view = this.buildView(record)
    record.generation += 1
    record.refs.clear()

    // 立刻按上次布局重新挂上：否则面板会一直黑着，直到用户碰巧改窗口大小。
    const layout = record.lastLayout
    if (layout?.visible) {
      record.lastRevision = 0
      this.applyLayout({ ...layout, revision: record.lastRevision + 1 })
    }
  }

  private createRecord(sessionId: string, viewport: PageViewport): PageRecord {
    const record: PageRecord = {
      pageId: `page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sessionId,
      // 先占位，随后 buildView 覆盖；类型上不留可空字段，避免到处判空。
      view: null as unknown as WebContentsView,
      attachedTo: null,
      lastRevision: 0,
      lastError: null,
      lastLayout: null,
      lastBounds: null,
      generation: 0,
      refs: new Map(),
      url: 'about:blank',
      title: '',
      loading: false,
      navSeq: 0,
      lastElements: [],
      viewport,
      queue: Promise.resolve(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    }

    record.view = this.buildView(record)

    return record
  }

  /** 把页面事件接到记录上；换视图时会重新绑一次。 */
  private wireContents(record: PageRecord, contents: WebContents): void {
    contents.on('will-navigate', (event, url) => {
      // 校验前先让旧 ref 失效：跨文档跳转后坐标一定变了。
      record.navSeq += 1
      this.invalidate(record)
      if (!isAllowedPageNavigation(url) && !url.startsWith('nioma-page://')) {
        event.preventDefault()
        return
      }
      record.url = url
    })
    // 主框架真正完成跨文档导航，或 SPA 改了路由：两种都重新观察。
    // 找到 record 后按 sessionId 推状态：渲染层的地址栏与 Tab 标签靠它更新。
    const sessionIdOf = (): string => record.sessionId
    contents.on('did-navigate', (_event, url) => {
      record.navSeq += 1
      this.invalidate(record)
      record.url = url
      this.syncState(record)
      this.emitState(sessionIdOf())
    })
    contents.on('did-navigate-in-page', (_event, url) => {
      record.navSeq += 1
      this.invalidate(record)
      record.url = url
      this.syncState(record)
      this.emitState(sessionIdOf())
    })
    contents.on('page-title-updated', () => {
      this.syncState(record)
      this.emitState(sessionIdOf())
    })
    contents.on('did-start-loading', () => {
      record.loading = true
      this.emitState(sessionIdOf())
    })
    contents.on('did-stop-loading', () => {
      record.loading = false
      this.syncState(record)
      this.emitState(sessionIdOf())
    })
  }

  private load(record: PageRecord, url: string): Promise<void> {
    record.loading = true
    this.invalidate(record)
    record.url = url

    return new Promise<void>((resolve, reject) => {
      const contents = record.view.webContents
      let settled = false
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (graceTimer) {
          clearTimeout(graceTimer)
          graceTimer = null
        }
        contents.removeListener('did-finish-load', onLoad)
        contents.removeListener('did-fail-load', onFail)
        record.loading = false
        if (error) {
          reject(error)
          return
        }
        this.syncState(record)
        resolve()
      }
      const timer = setTimeout(() => {
        finish(new Error(describeError('PAGE_TIMEOUT', `加载 ${url}`)))
      }, LOAD_TIMEOUT_MS)
      const onLoad = (): void => {
        // Chromium 加载失败时会渲染自己的错误页，并且**照样**触发 did-finish-load，
        // `getURL()` 还返回目标地址（不是 chrome-error://）。不识别这一层，
        // 就会把「连接被拒」当成加载成功：用户看到一个错误页，面板却没有任何提示。
        //
        // 判别依据是页面自己的导航响应：真实加载有 status（200/404…），
        // 错误页是 0。不能用 getURL() 判断，也不能只看 did-fail-load ——
        // 后者在 IPv6→IPv4 回退时也会触发（那次是真成功）。
        if (!failureDetail) {
          finish()
          return
        }
        void contents
          .executeJavaScript(
            '(() => { const e = performance.getEntriesByType("navigation")[0]; return e ? (e.responseStatus || 0) : 0 })()',
            true,
          )
          .then((status: unknown) => {
            if (typeof status === 'number' && status > 0) {
              // 有响应状态：回退后的真实加载成功了。
              finish()
              return
            }
            finish(new Error(describeError('PAGE_LOAD_FAILED', failureDetail ?? '页面无法加载')))
          })
          .catch(() => finish(new Error(describeError('PAGE_LOAD_FAILED', failureDetail ?? '页面无法加载'))))
      }
      /**
       * 主框架失败**不要立刻判死**。
       *
       * Chromium 会做地址回退（例如 `localhost` 先试 ::1 被拒、再试 127.0.0.1 成功），
       * 中间会派发一次 `did-fail-load`。立刻 reject 就会出现「页面明明打开了，
       * 却报 ERR_CONNECTION_REFUSED」。这里给一个短暂的宽限窗口等成功事件。
       */
      let graceTimer: NodeJS.Timeout | null = null
      let failureDetail: string | null = null
      const onFail = (
        _event: unknown,
        code: number,
        description: string,
        _validatedUrl: string,
        isMainFrame: boolean,
      ): void => {
        // -3 是「用户或脚本中止加载」，子资源失败与主文档无关。
        if (!isMainFrame || code === -3) return
        failureDetail = `${code} ${description}`
        if (graceTimer) return
        graceTimer = setTimeout(() => {
          graceTimer = null
          finish(new Error(describeError('PAGE_LOAD_FAILED', `${code} ${description}`)))
        }, 600)
      }

      contents.once('did-finish-load', onLoad)
      contents.on('did-fail-load', onFail)
      void contents.loadURL(url).catch((error: unknown) => {
        finish(
          new Error(
            describeError('PAGE_LOAD_FAILED', error instanceof Error ? error.message : String(error)),
          ),
        )
      })
    })
  }

  private require(sessionId: string): PageRecord {
    this.assertAlive()
    const record = this.activeOf(sessionId)
    if (!record) {
      throw new Error(describeError('PAGE_NOT_OPEN'))
    }
    record.lastUsedAt = Date.now()
    return record
  }

  /** 同一页面的操作串行；失败不拖垮后续队列。 */
  private run<T>(record: PageRecord, task: () => Promise<T>): Promise<T> {
    const next = record.queue.then(task, task)
    record.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async cdp<T>(
    record: PageRecord,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = CDP_TIMEOUT_MS,
  ): Promise<T> {
    const debuggerSession = record.view.webContents.debugger
    if (!debuggerSession.isAttached()) debuggerSession.attach('1.3')
    return withTimeout(
      () => debuggerSession.sendCommand(method, params) as Promise<T>,
      method,
      timeoutMs,
    )
  }

  private async evaluate<T>(record: PageRecord, expression: string, timeoutMs?: number): Promise<T> {
    const response = await this.cdp<{ result?: unknown; exceptionDetails?: unknown }>(
      record,
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      timeoutMs ?? CDP_TIMEOUT_MS,
    )
    if (response.exceptionDetails) {
      const detail = asRecord(response.exceptionDetails)
      const text = detail ? String(asRecord(detail.exception)?.description ?? '脚本执行失败') : '脚本执行失败'
      throw new Error(text)
    }
    const result = asRecord(response.result)
    return (result ? result.value : undefined) as T
  }

  /**
   * 取一张 PNG。
   *
   * 必须优先走 CDP：`WebContentsView` 没挂到窗口时没有显示表面，
   * `capturePage()` 会直接报 "Current display surface not available for capture" ——
   * 而 Agent 常常在页面还没显示（面板没打开）时就要截图。
   */
  private async capturePng(record: PageRecord): Promise<Buffer> {
    try {
      const response = await this.cdp<{ data?: string }>(
        record,
        'Page.captureScreenshot',
        { format: 'png' },
        SCREENSHOT_TIMEOUT_MS,
      )
      if (typeof response.data === 'string' && response.data.length > 0) {
        return Buffer.from(response.data, 'base64')
      }
    } catch {
      // CDP 失败再退回 capturePage：已挂载的视图这条路是好的。
    }
    const image = await withTimeout(
      () => record.view.webContents.capturePage(),
      'Page.captureScreenshot',
      SCREENSHOT_TIMEOUT_MS,
    )
    if (image.isEmpty()) throw new Error(describeError('PAGE_SCREENSHOT_EMPTY'))
    return image.toPNG()
  }

  private invalidate(record: PageRecord): void {
    record.generation += 1
    record.refs.clear()
  }

  private syncState(record: PageRecord): void {
    if (record.view.webContents.isDestroyed()) return
    record.title = record.view.webContents.getTitle()
    record.url = record.view.webContents.getURL() || record.url
  }

  private state(record: PageRecord): PageState {
    this.syncState(record)
    return {
      pageId: record.pageId,
      url: record.url,
      title: record.title,
      generation: record.generation,
      loading: record.loading,
    }
  }

  private resolveRef(record: PageRecord, ref: string): RefEntry {
    const entry = record.refs.get(ref)
    if (!entry || entry.generation !== record.generation) {
      throw new Error(describeError('PAGE_REF_STALE'))
    }
    return entry
  }

  /** ref 的落点：先滚进视口，再取盒模型中心；两者之间页面可能已变。 */
  private async centerForRef(record: PageRecord, backendNodeId: number): Promise<{ x: number; y: number }> {
    await this.cdp(record, 'DOM.scrollIntoViewIfNeeded', { backendNodeId })
    const box = await this.cdp<{ model?: unknown }>(record, 'DOM.getBoxModel', { backendNodeId })
    const quad = asRecord(box.model)?.content
    if (!Array.isArray(quad) || quad.length < 8 || !quad.every((value) => typeof value === 'number')) {
      throw new Error(describeError('PAGE_TARGET_UNCLICKABLE'))
    }
    const points = quad as number[]
    const x = ((points[0] ?? 0) + (points[2] ?? 0) + (points[4] ?? 0) + (points[6] ?? 0)) / 4
    const y = ((points[1] ?? 0) + (points[3] ?? 0) + (points[5] ?? 0) + (points[7] ?? 0)) / 4
    return { x, y }
  }

  private async click(record: PageRecord, input: PageActInput): Promise<void> {
    if (input.ref) {
      const target = this.resolveRef(record, input.ref)
      const { x, y } = await this.centerForRef(record, target.backendNodeId)
      await this.cdp(record, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await this.cdp(record, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
      return
    }
    const selector = this.requireSelector(input.selector)
    const clicked = await this.evaluate<boolean>(record, `(() => {
      const el = document.querySelector(${jsString(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`)
    if (!clicked) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
  }

  private async hover(record: PageRecord, input: PageActInput): Promise<void> {
    if (input.ref) {
      const target = this.resolveRef(record, input.ref)
      const { x, y } = await this.centerForRef(record, target.backendNodeId)
      await this.cdp(record, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      return
    }
    const selector = this.requireSelector(input.selector)
    const hovered = await this.evaluate<boolean>(record, `(() => {
      const el = document.querySelector(${jsString(selector)});
      if (!el) return false;
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
      return true;
    })()`)
    if (!hovered) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
  }

  private async fill(record: PageRecord, input: PageActInput): Promise<void> {
    const text = clampFillChars(input.text ?? '')
    if (input.ref) {
      const target = this.resolveRef(record, input.ref)
      if (!target.editable) throw new Error(describeError('PAGE_TARGET_NOT_EDITABLE', target.label))
      await this.cdp(record, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendNodeId })
      // 与 selector 路径一致：整段替换（受控输入走原生 setter + input/change 事件），
      // 不依赖快捷键全选是否在隐藏窗口/非焦点状态下生效。
      const resolved = await this.cdp<{ object?: { objectId?: string } }>(record, 'DOM.resolveNode', {
        backendNodeId: target.backendNodeId,
      })
      const objectId = resolved.object?.objectId
      if (!objectId) throw new Error(describeError('PAGE_TARGET_MISSING', input.ref))
      const fillScript = `function (value) {
        const el = this;
        el.focus();
        if (el.isContentEditable) {
          el.textContent = value;
        } else {
          const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
          if (setter) setter.call(el, value); else el.value = value;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }`
      const response = await this.cdp<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
        record,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: fillScript,
          arguments: [{ value: text }],
          returnByValue: true,
        },
      )
      if (response.result?.value !== true) throw new Error(describeError('PAGE_TARGET_MISSING', input.ref))
      return
    }

    const selector = this.requireSelector(input.selector)
    const filled = await this.evaluate<boolean>(record, `(() => {
      const el = document.querySelector(${jsString(selector)});
      if (!el) return false;
      const value = ${jsString(text)};
      el.focus();
      if (el.isContentEditable) {
        el.textContent = value;
      } else {
        const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(el, value); else el.value = value;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`)
    if (!filled) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
  }

  private async press(record: PageRecord, input: PageActInput): Promise<void> {
    const key = input.key?.trim()
    if (!key) throw new Error('press 需要 key。')
    const known = KEY_TABLE[key]
    if (known) {
      const event = { key, code: known.code, windowsVirtualKeyCode: known.windowsVirtualKeyCode }
      await this.cdp(record, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event })
      await this.cdp(record, 'Input.dispatchKeyEvent', { type: 'keyUp', ...event })
      return
    }
    // 非导航键按文本输入处理，避免把任意字符映射到错误的虚拟键码。
    await this.cdp(record, 'Input.insertText', { text: key })
  }

  private async scroll(record: PageRecord, input: PageActInput): Promise<void> {
    if (input.position) {
      await this.evaluate<boolean>(record, `(() => {
        window.scrollTo({ top: ${input.position === 'top' ? 0 : 'document.body.scrollHeight'}, behavior: 'instant' });
        return true;
      })()`)
      return
    }
    const deltaY = clampScrollDelta(input.deltaY ?? 0)
    const { width, height } = record.viewport
    await this.cdp(record, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(width / 2),
      y: Math.round(height / 2),
      deltaX: 0,
      deltaY,
    })
  }

  private async select(record: PageRecord, input: PageActInput): Promise<void> {
    const option = input.option
    if (!option || (option.value === undefined && option.label === undefined && option.index === undefined)) {
      throw new Error('select 需要 option.value / label / index 之一。')
    }
    const optionValue = {
      value: option.value === undefined ? null : option.value,
      label: option.label === undefined ? null : option.label,
      index: option.index === undefined ? null : option.index,
    }
    const optionLiteral = JSON.stringify(optionValue)
    // 注意用普通函数：Runtime.callFunctionOn 的 this 是目标节点对象。
    const applyScript = `function (opt) {
      const el = this;
      if (!(el instanceof HTMLSelectElement)) return false;
      let target = null;
      if (opt.value !== null) target = Array.from(el.options).find((item) => item.value === opt.value) ?? null;
      if (!target && opt.label !== null) target = Array.from(el.options).find((item) => item.text.trim() === opt.label) ?? null;
      if (!target && opt.index !== null) target = el.options[opt.index] ?? null;
      if (!target) return false;
      el.value = target.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }`
    if (input.ref) {
      // 与 mock/真实契约对齐：select 也应支持 ref（之前只认 selector，ref 调用会报缺参数）。
      const target = this.resolveRef(record, input.ref)
      await this.cdp(record, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendNodeId })
      const resolved = await this.cdp<{ object?: { objectId?: string } }>(record, 'DOM.resolveNode', {
        backendNodeId: target.backendNodeId,
      })
      const objectId = resolved.object?.objectId
      if (!objectId) throw new Error(describeError('PAGE_TARGET_MISSING', input.ref))
      const response = await this.cdp<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
        record,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: applyScript,
          arguments: [{ value: optionValue }],
          returnByValue: true,
        },
      )
      if (response.result?.value !== true) throw new Error(describeError('PAGE_TARGET_MISSING', input.ref))
      return
    }
    const selector = this.requireSelector(input.selector)
    const selected = await this.evaluate<boolean>(record, `(() => {
      const el = document.querySelector(${jsString(selector)});
      if (!el) return false;
      return (${applyScript}).call(el, ${optionLiteral});
    })()`)
    if (!selected) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
  }

  private requireSelector(selector?: string): string {
    const value = selector?.trim()
    if (!value) throw new Error('这个操作需要 ref 或 selector。')
    return value
  }

  /** 销毁会话的全部标签（会话删除、退出、闲置回收）。 */
  private destroyExisting(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    for (const pageId of [...session.tabs.keys()]) this.destroyTab(session, pageId, true)
    this.emitState(sessionId)
  }

  /** 销毁单个标签；`keepSession` 为真时不删会话条目（由调用方统一删）。 */
  private destroyTab(session: SessionPages, pageId: string, keepSession = false): void {
    const record = session.tabs.get(pageId)
    if (!record) return
    session.tabs.delete(pageId)
    this.detachView(record)
    try {
      const contents = record.view.webContents
      if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach()
    } catch {
      // 已在销毁流程里，detach 失败不影响回收。
    }
    try {
      if (!record.view.webContents.isDestroyed()) record.view.webContents.close()
    } catch {
      // close 在应用退出阶段可能抛错；页面已经不再被引用，忽略即可。
    }
    if (!keepSession) {
      // 关掉激活标签后，激活位置落到剩下的第一个。
      if (session.activePageId === pageId) {
        const next = session.tabs.keys().next()
        session.activePageId = next.done ? '' : next.value
      }
      if (session.tabs.size === 0) this.sessions.delete(session.sessionId)
    }
  }

  /** 从宿主窗口摘除视图；重复调用安全。 */
  private detachView(record: PageRecord): void {
    const owner = record.attachedTo
    record.attachedTo = null
    if (!owner) return
    try {
      if (!owner.isDestroyed()) owner.contentView.removeChildView(record.view)
    } catch {
      // 宿主或视图已被销毁；摘除失败不影响后续流程。
    }
    try {
      if (!record.view.webContents.isDestroyed()) record.view.setVisible(false)
    } catch {
      // 同上。
    }
  }

  private emitState(sessionId: string): void {
    const listener = this.stateListener
    if (!listener) return
    const record = this.activeOf(sessionId)
    if (!record) {
      listener({
        sessionId,
        activePageId: null,
        tabs: [],
        url: '',
        title: '',
        loading: false,
        open: false,
      })
      return
    }
    this.syncState(record)
    listener(this.buildState(sessionId, record))
  }

  /** 标签数超限时回收最久未用的（不回收激活标签）。 */
  private pruneTabs(session: SessionPages): void {
    while (session.tabs.size > MAX_TABS_PER_SESSION) {
      let oldestId: string | null = null
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [pageId, tab] of session.tabs) {
        if (pageId === session.activePageId) continue
        if (tab.lastUsedAt < oldestAt) {
          oldestAt = tab.lastUsedAt
          oldestId = pageId
        }
      }
      if (!oldestId) break
      this.destroyTab(session, oldestId, true)
    }
  }

  /** 兜底回收：闲置太久的会话页面不该一直占着 Chromium 进程。 */
  private pruneIdle(): void {
    if (this.sessions.size < MAX_PAGES) return
    const now = Date.now()
    for (const [sessionId, session] of this.sessions) {
      if (this.sessions.size < MAX_PAGES) break
      const idle = [...session.tabs.values()].every((tab) => now - tab.lastUsedAt > IDLE_TTL_MS)
      if (idle) this.destroyExisting(sessionId)
    }
  }

  /** 用户切换标签。 */
  async selectTab(sessionId: string, pageId: string): Promise<PageViewState | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    if (!session.tabs.has(pageId)) return null
    session.activePageId = pageId
    this.emitState(sessionId)
    return this.currentState(sessionId)
  }
}

/** 页面内取正文的粗略 Markdown 化：只保留标题/段落/列表/代码块，够模型读结构。 */
function markdownExpression(selector: string): string {
  return `(() => {
    const root = document.querySelector(${jsString(selector)});
    if (!root) return null;
    const lines = [];
    const push = (text, prefix) => {
      const normalized = (text || '').replace(/[ \\t]+/g, ' ').replace(/\\n{2,}/g, '\\n').trim();
      if (normalized) lines.push((prefix || '') + normalized);
    };
    for (const el of root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre,blockquote')) {
      const tag = el.tagName.toLowerCase();
      if (el.closest('pre') && tag !== 'pre') continue;
      if (tag === 'pre') {
        lines.push('\\n\\u0060\\u0060\\u0060\\n' + el.textContent.trim() + '\\n\\u0060\\u0060\\u0060\\n');
        continue;
      }
      if (tag === 'li') { push(el.textContent, '- '); continue; }
      if (tag === 'blockquote') { push(el.textContent, '> '); continue; }
      if (tag.startsWith('h')) { push(el.textContent, '#'.repeat(Number(tag[1]) || 1) + ' '); continue; }
      push(el.textContent, '');
    }
    return lines.join('\\n');
  })()`
}

function waitExpression(condition: PageWaitCondition): string {
  const value = jsString(condition.value)
  if (condition.kind === 'url') {
    return `(() => location.href.includes(${value}))()`
  }
  if (condition.kind === 'text') {
    return `(() => (document.body?.innerText || '').includes(${value}))()`
  }
  return `(() => { try { return Boolean(document.querySelector(${value})); } catch { return false; } })()`
}
