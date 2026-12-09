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
  type PageActInput,
  type PageBox,
  type PageElement,
  type PageExtractInput,
  type PageExtractResult,
  type PageFindQuery,
  type PageObservation,
  type PageOpenInput,
  type PageScreenshotResult,
  type PageState,
  type PageViewport,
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
} from './page-policy'
import { buildPageFileUrl, registerPageDirectory, resolveLocalPageFile } from './page-local'
import { installPageProtocol } from './page-protocol'

const CDP_TIMEOUT_MS = 8_000
const OBSERVE_TIMEOUT_MS = 5_000
const LOAD_TIMEOUT_MS = 20_000
const SCREENSHOT_TIMEOUT_MS = 10_000
const IDLE_TTL_MS = 30 * 60 * 1000
const MAX_PAGES = 4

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
  /** 最近一次有效布局（含 zoom 换算后的坐标），重新挂载时复用它。 */
  lastBounds: { x: number; y: number; width: number; height: number } | null
  generation: number
  refs: Map<string, RefEntry>
  url: string
  title: string
  loading: boolean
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

export class PageSessionService {
  private readonly pages = new Map<string, PageRecord>()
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

  /** 打开页面；同一会话重复打开即替换旧页面（单页模型）。 */
  async open(sessionId: string, input: PageOpenInput): Promise<PageState> {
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

    this.destroyExisting(sessionId)
    this.pruneIdle()

    const record = this.createRecord(sessionId, viewport)
    this.pages.set(sessionId, record)
    try {
      await this.load(record, url)
    } catch (error) {
      this.destroyExisting(sessionId)
      throw error
    }
    return this.state(record)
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
    return this.run(record, async () => {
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
      return {
        pageId: record.pageId,
        url: record.url,
        title: record.title,
        generation: record.generation,
        elements,
        truncated: counts.candidates > elements.length,
        counts,
      }
    })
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

  async act(sessionId: string, input: PageActInput): Promise<PageState> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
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
      this.syncState(record)
      return this.state(record)
    })
  }

  async extract(sessionId: string, input: PageExtractInput): Promise<PageExtractResult> {
    const record = this.require(sessionId)
    const selector = input.selector?.trim() || 'body'
    const maxChars = clampExtractChars(input.maxChars)

    return this.run(record, async () => {
      if (input.mode === 'box') {
        const box = await this.evaluate<PageBox | null>(record, `(() => {
          const el = document.querySelector(${jsString(selector)});
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
        })()`)
        if (!box) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
        return { pageId: record.pageId, url: record.url, mode: 'box', selector, box }
      }

      if (input.mode === 'style') {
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
        return { pageId: record.pageId, url: record.url, mode: 'style', selector, styles }
      }

      const raw = input.mode === 'markdown'
        ? await this.evaluate<string | null>(record, markdownExpression(selector))
        : await this.evaluate<string | null>(record, `(() => {
            const el = document.querySelector(${jsString(selector)});
            return el ? el.innerText : null;
          })()`)

      if (raw === null) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
      const truncated = raw.length > maxChars
      return {
        pageId: record.pageId,
        url: record.url,
        mode: input.mode,
        selector,
        text: truncated ? raw.slice(0, maxChars) : raw,
        truncated,
      }
    })
  }

  async screenshot(sessionId: string): Promise<PageScreenshotResult> {
    const record = this.require(sessionId)
    return this.run(record, async () => {
      const image = await withTimeout(
        () => record.view.webContents.capturePage(),
        'Page.captureScreenshot',
        SCREENSHOT_TIMEOUT_MS,
      )
      if (image.isEmpty()) throw new Error(describeError('PAGE_SCREENSHOT_EMPTY'))
      const { width, height } = image.getSize()
      if (width <= 0 || height <= 0) throw new Error(describeError('PAGE_SCREENSHOT_EMPTY'))
      const buffer = image.toPNG()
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
          return { pageId: record.pageId, url: record.url, matched: true, waitedMs: Date.now() - startedAt }
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250))
      }
      return { pageId: record.pageId, url: record.url, matched: false, waitedMs: Date.now() - startedAt }
    })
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
    const record = this.pages.get(layout.sessionId)
    if (!record) return
    if (!isNewLayoutRevision(layout.revision, record.lastRevision)) return
    record.lastRevision = layout.revision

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
    const record = this.pages.get(sessionId)
    if (!record || record.view.webContents.isDestroyed()) return null
    this.syncState(record)
    return {
      sessionId,
      pageId: record.pageId,
      url: record.url,
      title: record.title,
      loading: record.loading,
      open: true,
    }
  }

  async close(sessionId: string): Promise<{ closed: boolean }> {
    const existed = this.pages.has(sessionId)
    this.destroyExisting(sessionId)
    return { closed: existed }
  }

  /** 应用退出与会话删除时调用；不抛错，销毁路径不能反过来打断退出流程。 */
  disposeAll(): void {
    this.disposed = true
    for (const sessionId of [...this.pages.keys()]) this.destroyExisting(sessionId)
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error('页面服务已停止。')
  }

  private createRecord(sessionId: string, viewport: PageViewport): PageRecord {
    const view = new WebContentsView({
      webPreferences: {
        partition: `persist:page-${sessionId}`,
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
    view.setBounds({ x: 0, y: 0, width: viewport.width, height: viewport.height })

    const record: PageRecord = {
      pageId: `page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      sessionId,
      view,
      attachedTo: null,
      lastRevision: 0,
      lastBounds: null,
      generation: 0,
      refs: new Map(),
      url: 'about:blank',
      title: '',
      loading: false,
      viewport,
      queue: Promise.resolve(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    }

    contents.on('will-navigate', (event, url) => {
      // 校验前先让旧 ref 失效：跨文档跳转后坐标一定变了。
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
      this.invalidate(record)
      record.url = url
      this.syncState(record)
      this.emitState(sessionIdOf())
    })
    contents.on('did-navigate-in-page', (_event, url) => {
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

    return record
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
      const onLoad = (): void => finish()
      const onFail = (
        _event: unknown,
        code: number,
        description: string,
        _validatedUrl: string,
        isMainFrame: boolean,
      ): void => {
        // -3 是「用户或脚本中止加载」，子资源失败与主文档无关。
        if (!isMainFrame || code === -3) return
        finish(new Error(describeError('PAGE_LOAD_FAILED', `${code} ${description}`)))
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
    const record = this.pages.get(sessionId)
    if (!record || record.view.webContents.isDestroyed()) {
      this.destroyExisting(sessionId)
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
      await this.cdp(record, 'DOM.focus', { backendNodeId: target.backendNodeId })
      await this.cdp(record, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'a',
        code: 'KeyA',
        modifiers: SELECT_ALL_MODIFIER,
        windowsVirtualKeyCode: 65,
      })
      await this.cdp(record, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        modifiers: SELECT_ALL_MODIFIER,
        windowsVirtualKeyCode: 65,
      })
      await this.cdp(record, 'Input.insertText', { text })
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
    const selector = this.requireSelector(input.selector)
    const option = input.option
    if (!option || (option.value === undefined && option.label === undefined && option.index === undefined)) {
      throw new Error('select 需要 option.value / label / index 之一。')
    }
    const selected = await this.evaluate<boolean>(record, `(() => {
      const el = document.querySelector(${jsString(selector)});
      if (!el || !(el instanceof HTMLSelectElement)) return false;
      const value = ${option.value === undefined ? 'null' : jsString(option.value)};
      const label = ${option.label === undefined ? 'null' : jsString(option.label)};
      const index = ${option.index === undefined ? 'null' : String(option.index)};
      let target = null;
      if (value !== null) target = Array.from(el.options).find((item) => item.value === value) ?? null;
      if (!target && label !== null) target = Array.from(el.options).find((item) => item.text.trim() === label) ?? null;
      if (!target && index !== null) target = el.options[index] ?? null;
      if (!target) return false;
      el.value = target.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`)
    if (!selected) throw new Error(describeError('PAGE_TARGET_MISSING', selector))
  }

  private requireSelector(selector?: string): string {
    const value = selector?.trim()
    if (!value) throw new Error('这个操作需要 ref 或 selector。')
    return value
  }

  private destroyExisting(sessionId: string): void {
    const record = this.pages.get(sessionId)
    if (!record) return
    this.pages.delete(sessionId)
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
    this.emitState(sessionId)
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
    const record = this.pages.get(sessionId)
    if (!record) {
      listener({ sessionId, pageId: '', url: '', title: '', loading: false, open: false })
      return
    }
    if (record.view.webContents.isDestroyed()) return
    this.syncState(record)
    listener({
      sessionId,
      pageId: record.pageId,
      url: record.url,
      title: record.title,
      loading: record.loading,
      open: true,
    })
  }

  /** 兜底回收：闲置太久的页面不该一直占着 Chromium 进程。 */
  private pruneIdle(): void {
    if (this.pages.size < MAX_PAGES) return
    const now = Date.now()
    for (const [sessionId, record] of this.pages) {
      if (this.pages.size < MAX_PAGES) break
      if (now - record.lastUsedAt > IDLE_TTL_MS) this.destroyExisting(sessionId)
    }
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
