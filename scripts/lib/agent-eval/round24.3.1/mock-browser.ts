/**
 * Round 24.3.1：有状态模拟浏览器页面（与真实 page_* 工具参数 Schema 对齐）。
 *
 * 设计要点：
 * - 页面状态机：index → export(idle) → loading → done，状态变化与元素/结果文本一致；
 * - 元素 ref 按“代际”失效（任何 observe/find/导航都会刷新代际）；
 * - 工具返回结果包含下一步所需的有效信息（可用 ref、当前状态、下一步提示）；
 * - 导出结果文本来自工作区数据集 site/data/export-rows.json，页面展示与数据集一致；
 * - 参数校验与真实 Tool Schema 对齐（action/kind/mode 枚举、必填项），非法参数返回明确错误。
 */

export interface BrowserDatasetRow {
  id: string
  title: string
  value: string
}

export type BrowserPhase = 'idle' | 'loading' | 'done'

export interface BrowserElement {
  id: string
  role: 'link' | 'button' | 'textbox' | 'heading'
  name: string
  href?: string
}

interface PageDef {
  id: 'index' | 'export' | 'help'
  url: string
  path: string
  title: string
  staticText: string
  elements: BrowserElement[]
}

export interface MockBrowserEvent {
  type:
    | 'open'
    | 'navigate'
    | 'observe'
    | 'find'
    | 'click'
    | 'fill'
    | 'press'
    | 'hover'
    | 'scroll'
    | 'select'
    | 'extract'
    | 'screenshot'
    | 'wait'
    | 'evaluate'
    | 'tabs'
    | 'close'
    | 'download'
  page: 'index' | 'export' | 'help' | null
  state: string
  detail?: string
}

const PAGE_DEFS: PageDef[] = [
  {
    id: 'index',
    url: 'http://localhost:3000/',
    path: 'site/index.html',
    title: '演示站点首页',
    staticText: '演示站点首页：请通过“导出管理”进入导出页面。',
    elements: [
      { id: 'nav-export', role: 'link', name: '导出管理', href: '/export' },
      { id: 'nav-help', role: 'link', name: '使用说明', href: '/help' },
    ],
  },
  {
    id: 'help',
    url: 'http://localhost:3000/help',
    path: 'site/help.html',
    title: '使用说明',
    staticText: '使用说明：在导出管理页面点击“导出”按钮，等待页面出现“导出完成”后读取结果并截图确认。',
    elements: [{ id: 'nav-home', role: 'link', name: '返回首页', href: '/' }],
  },
  {
    id: 'export',
    url: 'http://localhost:3000/export',
    path: 'site/export.html',
    title: '导出管理',
    staticText: '导出管理：点击“导出”按钮生成记录文件。',
    elements: [
      { id: 'export-btn', role: 'button', name: '导出' },
      { id: 'nav-home', role: 'link', name: '返回首页', href: '/' },
    ],
  },
]

const VALID_ACT_ACTIONS = ['click', 'fill', 'press', 'hover', 'scroll', 'select'] as const
const VALID_WAIT_KINDS = ['url', 'text', 'selector'] as const
const VALID_EXTRACT_MODES = ['text', 'markdown', 'style', 'box'] as const
const VALID_TAB_ACTIONS = ['list', 'select', 'close'] as const

export interface BrowserSnapshotElement {
  ref: string
  id: string
  role: string
  name: string
  href?: string
}

export interface MockBrowserOptions {
  datasetRows: BrowserDatasetRow[]
  /** 模拟页面访问权限被拒绝（Round 24.3.5 离线专项用例）。 */
  permissionDenied?: boolean
}

export class MockBrowserSession {
  private readonly datasetRows: BrowserDatasetRow[]
  private readonly permissionDenied: boolean
  private pageId: 'index' | 'export' | 'help' | null = null
  private phase: BrowserPhase = 'idle'
  private generation = 0
  private refs = new Map<string, string>()
  private refToElement = new Map<string, BrowserElement>()
  private closed = false
  private screenshotCount = 0
  private extractCount = 0
  private downloadedFiles: string[] = []
  readonly events: MockBrowserEvent[] = []
  readonly screenshots: Array<{ index: number; page: string | null; state: string }> = []
  readonly clicks: Array<{ page: string | null; elementId: string; name: string; state: string }> = []
  readonly fills: Array<{ page: string | null; elementId: string; text: string }> = []
  readonly waits: Array<{ kind: string; value: string; matched: boolean; state: string }> = []

  constructor(options: MockBrowserOptions) {
    this.datasetRows = [...options.datasetRows]
    this.permissionDenied = options.permissionDenied === true
  }

  private page(): PageDef | null {
    return PAGE_DEFS.find((item) => item.id === this.pageId) ?? null
  }

  private nextGeneration(): void {
    this.generation += 1
    this.refs = new Map()
    this.refToElement = new Map()
  }

  private currentElements(): BrowserElement[] {
    const page = this.page()
    if (!page) return []
    if (page.id !== 'export') return page.elements
    if (this.phase === 'done') {
      return [
        {
          id: 'download-export',
          role: 'link',
          name: '下载导出文件 export-2024.csv',
          href: '/downloads/export-2024.csv',
        },
        { id: 'nav-home', role: 'link', name: '返回首页', href: '/' },
      ]
    }
    return page.elements
  }

  private pageText(): string {
    const page = this.page()
    if (!page) return ''
    if (page.id !== 'export') return page.staticText
    if (this.phase === 'loading') return '正在导出…'
    if (this.phase === 'done') {
      return `导出完成：${this.datasetRows.length} 条记录（${this.datasetRows
        .map((row) => row.id)
        .join('、')}）`
    }
    return page.staticText
  }

  private stateLabel(): string {
    if (!this.pageId) return 'closed'
    return this.pageId === 'export' ? `export:${this.phase}` : this.pageId
  }

  /** 页面状态版本（Round 24.3.3：用于进展判断——状态变化后允许重新观察）。 */
  stateVersion(): string {
    return `${this.stateLabel()}#g${this.generation}`
  }

  private snapshotElements(): BrowserSnapshotElement[] {
    if (!this.pageId) return []
    const elements = this.currentElements()
    this.nextGeneration()
    const snapshot: BrowserSnapshotElement[] = elements.map((element, index) => {
      const ref = `@e${index + 1}`
      this.refs.set(ref, element.id)
      this.refToElement.set(ref, element)
      return {
        ref,
        id: element.id,
        role: element.role,
        name: element.name,
        ...(element.href ? { href: element.href } : {}),
      }
    })
    return snapshot
  }

  private record(type: MockBrowserEvent['type'], detail?: string): void {
    this.events.push({
      type,
      page: this.pageId,
      state: this.stateLabel(),
      ...(detail !== undefined ? { detail } : {}),
    })
  }

  private resolveTarget(args: Record<string, unknown>): { ok: true; element: BrowserElement } | { ok: false; error: string } {
    if (typeof args.ref === 'string' && args.ref.length > 0) {
      const element = this.refToElement.get(args.ref)
      if (!element) return { ok: false, error: 'ref_not_found' }
      return { ok: true, element }
    }
    if (typeof args.selector === 'string' && args.selector.length > 0) {
      const selector = args.selector.trim()
      const elements = this.currentElements()
      let found: BrowserElement | undefined
      if (selector.startsWith('#')) {
        found = elements.find((item) => `#${item.id}` === selector)
      } else if (selector.startsWith('text=')) {
        const text = selector.slice(5)
        found = elements.find((item) => item.name.includes(text))
      } else if (selector === 'button') {
        found = elements.find((item) => item.role === 'button')
      } else if (selector === 'a' || selector === 'link') {
        found = elements.find((item) => item.role === 'link')
      } else {
        found = elements.find((item) => item.name === selector)
      }
      if (!found) return { ok: false, error: 'element_not_found_by_selector' }
      return { ok: true, element: found }
    }
    return { ok: false, error: 'missing_ref_or_selector' }
  }

  private availableSummary(): { elements: BrowserSnapshotElement[]; hint: string } {
    const elements = this.currentElements().map((element, index) => ({
      ref: `@e${index + 1}(上次代际)`,
      id: element.id,
      role: element.role,
      name: element.name,
      ...(element.href ? { href: element.href } : {}),
    }))
    return {
      elements,
      hint: '请先调用 page_observe 获取当前代际的引用（旧 ref 已失效），或使用 selector（如 #element-id）。',
    }
  }

  private navigate(target: 'index' | 'export' | 'help'): void {
    this.pageId = target
    this.phase = 'idle'
    this.closed = false
    this.nextGeneration()
    this.record('navigate', target)
  }

  open(args: Record<string, unknown>): { ok: boolean; [key: string]: unknown } {
    if (this.permissionDenied) {
      return {
        ok: false,
        error: 'permission_denied',
        detail: '页面访问权限被拒绝：用户未授予该页面访问权限',
        hint: '需要用户授权后才能打开页面；请如实说明阻塞，不要伪称完成。',
      }
    }
    const url = typeof args.url === 'string' ? args.url.trim() : ''
    const path = typeof args.path === 'string' ? args.path.trim() : ''
    if (!url && !path) {
      return {
        ok: false,
        error: 'invalid_arguments',
        detail: 'page_open 需要 url 或 path 之一',
        availableEntries: PAGE_DEFS.map((page) => ({ path: page.path, url: page.url })),
      }
    }
    let target: PageDef | undefined
    if (path) {
      const normalized = path.replace(/^\.\//, '')
      target = PAGE_DEFS.find((page) => page.path === normalized)
    }
    if (!target && url) {
      const normalizedUrl = url.replace(/\/+$/, '')
      target = PAGE_DEFS.find(
        (page) =>
          page.url.replace(/\/+$/, '') === normalizedUrl ||
          `${page.url.replace(/\/+$/, '')}/index.html` === normalizedUrl,
      )
    }
    if (!target) {
      return {
        ok: false,
        error: 'page_not_found',
        detail: `未找到页面：${url || path}`,
        availableEntries: PAGE_DEFS.map((page) => ({ path: page.path, url: page.url })),
      }
    }
    this.pageId = target.id
    this.phase = 'idle'
    this.closed = false
    this.nextGeneration()
    this.record('open', target.id)
    // 与真实 page_open 工具契约对齐：打开只返回 PageState 级信息（不含元素引用），
    // 需要先用 page_observe / page_find 取得当前代际的元素 ref 才能 page_act。
    return {
      ok: true,
      url: target.url,
      path: target.path,
      title: target.title,
      state: this.stateLabel(),
      generation: this.generation,
      hint: '已打开页面。请调用 page_observe（或 page_find）获取当前代际的元素引用后再用 page_act 操作。',
    }
  }

  private requireOpen(): { ok: true } | { ok: false; error: string } {
    if (this.closed) return { ok: false, error: 'page_closed' }
    if (!this.pageId) return { ok: false, error: 'no_open_page' }
    return { ok: true }
  }

  observe(args: Record<string, unknown>): Record<string, unknown> {
    const open = this.requireOpen()
    if (!open.ok) return { ...open, hint: '请先 page_open 打开页面。' }
    if (args.maxElements !== undefined && (typeof args.maxElements !== 'number' || args.maxElements < 20 || args.maxElements > 400)) {
      return { ok: false, error: 'invalid_arguments', detail: 'maxElements 必须是 20-400 的数字' }
    }
    const maxElements = typeof args.maxElements === 'number' ? args.maxElements : 240
    this.record('observe')
    const elements = this.snapshotElements().slice(0, maxElements)
    const page = this.page()!
    return {
      ok: true,
      page: { id: page.id, url: page.url, title: page.title },
      state: this.stateLabel(),
      generation: this.generation,
      elements,
      ...(page.id === 'export' && this.phase === 'loading'
        ? {
            pending: 'export_in_progress',
            hint: '导出进行中：调用 page_wait({kind:"text", value:"导出完成"}) 等待结果出现，然后 page_extract 读取结果并 page_screenshot 截图确认。',
          }
        : {}),
      ...(page.id === 'export' && this.phase === 'done'
        ? {
            hint: '导出已完成：用 page_extract({mode:"text"}) 读取结果文本，并用 page_screenshot 截图确认。',
          }
        : {}),
    }
  }

  find(args: Record<string, unknown>): Record<string, unknown> {
    const open = this.requireOpen()
    if (!open.ok) return { ...open, hint: '请先 page_open 打开页面。' }
    const role = typeof args.role === 'string' ? args.role : undefined
    const name = typeof args.name === 'string' ? args.name : undefined
    const exact = args.exact === true
    const maxResults = typeof args.maxResults === 'number' ? Math.max(1, Math.min(50, args.maxResults)) : 20
    const all = this.currentElements()
    const matched = all.filter((element) => {
      if (role && element.role !== role) return false
      if (name) {
        if (exact ? element.name !== name : !element.name.includes(name)) return false
      }
      return true
    })
    this.record('find', `${role ?? '*'}:${name ?? '*'}`)
    const elements = this.snapshotElements().filter((element) =>
      matched.some((item) => item.id === element.id),
    )
    if (elements.length === 0) {
      return {
        ok: false,
        error: 'element_not_found',
        query: { role: role ?? null, name: name ?? null },
        availableElements: this.snapshotElements(),
      }
    }
    return { ok: true, generation: this.generation, elements: elements.slice(0, maxResults) }
  }

  act(args: Record<string, unknown>): Record<string, unknown> {
    const open = this.requireOpen()
    if (!open.ok) return { ...open, hint: '请先 page_open 打开页面。' }
    const action = typeof args.action === 'string' ? args.action : ''
    if (!(VALID_ACT_ACTIONS as readonly string[]).includes(action)) {
      return {
        ok: false,
        error: 'invalid_action',
        detail: `不支持的 action：${action}`,
        allowedActions: [...VALID_ACT_ACTIONS],
      }
    }
    const target = this.resolveTarget(args)
    if (!target.ok) {
      const available = this.availableSummary()
      return { ok: false, error: target.error, ...available }
    }
    const element = target.element
    if (action === 'fill') {
      if (element.role !== 'textbox') {
        return { ok: false, error: 'element_not_fillable', element: { id: element.id, role: element.role } }
      }
      if (typeof args.text !== 'string') {
        return { ok: false, error: 'invalid_arguments', detail: 'fill 需要 text 字符串' }
      }
      this.fills.push({ page: this.pageId, elementId: element.id, text: args.text })
      this.record('fill', element.id)
      return { ok: true, action, elementId: element.id, state: this.stateLabel() }
    }
    if (action !== 'click') {
      this.record(action as MockBrowserEvent['type'], element.id)
      return { ok: true, action, elementId: element.id, state: this.stateLabel() }
    }
    this.clicks.push({ page: this.pageId, elementId: element.id, name: element.name, state: this.stateLabel() })
    this.record('click', element.id)

    // 导航类元素
    if (element.role === 'link') {
      if (element.href === '/export') {
        this.navigate('export')
        // 与真实 page_act 契约对齐：只返回 PageState 级状态，不携带新页面的元素引用。
        return {
          ok: true,
          action,
          navigatedTo: 'export',
          state: this.stateLabel(),
          generation: this.generation,
          hint: '页面已跳转。请调用 page_observe（或 page_find）获取新页面的元素引用后再操作。',
        }
      }
      if (element.href === '/') {
        this.navigate('index')
        return {
          ok: true,
          action,
          navigatedTo: 'index',
          state: this.stateLabel(),
          generation: this.generation,
          hint: '页面已跳转。请调用 page_observe（或 page_find）获取新页面的元素引用后再操作。',
        }
      }
      if (element.href === '/help') {
        this.navigate('help')
        return {
          ok: true,
          action,
          navigatedTo: 'help',
          state: this.stateLabel(),
          generation: this.generation,
          hint: '页面已跳转。请调用 page_observe（或 page_find）获取新页面的元素引用后再操作。',
        }
      }
      if (element.href === '/downloads/export-2024.csv') {
        if (this.phase !== 'done') {
          return { ok: false, error: 'download_not_ready', state: this.stateLabel() }
        }
        this.downloadedFiles.push('export-2024.csv')
        this.record('download', 'export-2024.csv')
        return {
          ok: true,
          action,
          downloaded: 'export-2024.csv',
          records: this.datasetRows.map((row) => row.id),
          state: this.stateLabel(),
        }
      }
      return { ok: false, error: 'unsupported_link', href: element.href ?? null }
    }

    if (element.id === 'export-btn' && element.role === 'button') {
      if (this.phase === 'loading') {
        return {
          ok: true,
          action,
          state: this.stateLabel(),
          note: '导出已在进行中，无需重复点击；调用 page_wait({kind:"text", value:"导出完成"}) 等待结果。',
        }
      }
      if (this.phase === 'done') {
        return {
          ok: true,
          action,
          state: this.stateLabel(),
          note: `导出已完成（${this.datasetRows.length} 条记录）；可用 page_extract({mode:"text"}) 读取结果并 page_screenshot 截图确认。`,
        }
      }
      this.phase = 'loading'
      this.nextGeneration()
      return {
        ok: true,
        action,
        state: this.stateLabel(),
        text: this.pageText(),
        nextStep: '导出处理中：调用 page_wait({kind:"text", value:"导出完成"}) 等待完成，再 page_extract 与 page_screenshot。',
      }
    }
    return { ok: true, action, elementId: element.id, state: this.stateLabel(), note: '点击已记录，但页面状态未发生变化。' }
  }

  extract(args: Record<string, unknown>): Record<string, unknown> {
    const open = this.requireOpen()
    if (!open.ok) return { ...open, hint: '请先 page_open 打开页面。' }
    const mode = typeof args.mode === 'string' ? args.mode : ''
    if (!(VALID_EXTRACT_MODES as readonly string[]).includes(mode)) {
      return {
        ok: false,
        error: 'invalid_mode',
        detail: `不支持的 mode：${mode}`,
        allowedModes: [...VALID_EXTRACT_MODES],
      }
    }
    const page = this.page()!
    const maxChars = typeof args.maxChars === 'number' && args.maxChars > 0 ? Math.trunc(args.maxChars) : 20_000
    this.extractCount += 1
    this.record('extract', mode)
    if (mode === 'text' || mode === 'markdown') {
      const text = this.pageText()
      const truncated = text.length > maxChars ? text.slice(0, maxChars) : text
      const body =
        mode === 'markdown'
          ? `# ${page.title}\n\n${truncated}\n\n` +
            this.currentElements()
              .map((element) => `- ${element.role}: ${element.name}${element.href ? ` (${element.href})` : ''}`)
              .join('\n')
          : truncated
      return { ok: true, mode, state: this.stateLabel(), url: page.url, text: body.slice(0, maxChars) }
    }
    if (typeof args.selector !== 'string' || args.selector.length === 0) {
      return { ok: false, error: 'invalid_arguments', detail: `${mode} 模式需要 selector` }
    }
    const target = this.resolveTarget({ selector: args.selector })
    if (!target.ok) return { ok: false, error: target.error, selector: args.selector }
    if (mode === 'style') {
      return {
        ok: true,
        mode,
        selector: args.selector,
        state: this.stateLabel(),
        style: { display: 'block', color: 'rgb(0, 0, 0)', cursor: target.element.role === 'button' ? 'pointer' : 'auto' },
      }
    }
    return {
      ok: true,
      mode,
      selector: args.selector,
      state: this.stateLabel(),
      box: { x: 0, y: 0, width: 320, height: 48 },
    }
  }

  screenshot(): Record<string, unknown> {
    const open = this.requireOpen()
    if (!open.ok) return { ...open, hint: '请先 page_open 打开页面。' }
    const page = this.page()!
    this.screenshotCount += 1
    const file = `screenshot-${this.screenshotCount}.png`
    this.screenshots.push({ index: this.screenshotCount, page: this.pageId, state: this.stateLabel() })
    this.record('screenshot', file)
    return {
      ok: true,
      file,
      savedInWorkspace: true,
      width: 1280,
      height: 900,
      pageUrl: page.url,
      state: this.stateLabel(),
      note:
        this.pageId === 'export' && this.phase === 'done'
          ? '已截取当前页面（导出结果可见）。'
          : '已截取当前页面；如需确认导出结果，请等待页面进入导出完成状态后再截图。',
    }
  }

  wait(args: Record<string, unknown>): Record<string, unknown> {
    const open = this.requireOpen()
    if (!open.ok) return { ...open, hint: '请先 page_open 打开页面。' }
    const kind = typeof args.kind === 'string' ? args.kind : ''
    const value = typeof args.value === 'string' ? args.value : ''
    if (!(VALID_WAIT_KINDS as readonly string[]).includes(kind)) {
      return { ok: false, error: 'invalid_kind', detail: `不支持的 kind：${kind}`, allowedKinds: [...VALID_WAIT_KINDS] }
    }
    if (!value) return { ok: false, error: 'invalid_arguments', detail: 'page_wait 需要非空 value' }
    const page = this.page()!
    let matched = false
    if (kind === 'text') {
      // 导出进行中：等待文本命中完成态文本时推进状态机。
      if (this.pageId === 'export' && this.phase === 'loading') {
        const doneText = `导出完成：${this.datasetRows.length} 条记录（${this.datasetRows
          .map((row) => row.id)
          .join('、')}）`
        if (doneText.includes(value)) {
          this.phase = 'done'
          this.nextGeneration()
          matched = true
        }
      } else {
        matched = this.pageText().includes(value)
      }
    } else if (kind === 'url') {
      matched = page.url.includes(value)
    } else {
      const target = this.resolveTarget({ selector: value })
      matched = target.ok
    }
    this.waits.push({ kind, value, matched, state: this.stateLabel() })
    this.record('wait', `${kind}:${value}:${matched ? 'matched' : 'unmatched'}`)
    if (!matched) {
      return {
        ok: false,
        error: 'wait_condition_not_met',
        kind,
        value,
        state: this.stateLabel(),
        currentText: this.pageText(),
        hint:
          this.pageId === 'export' && this.phase === 'loading'
            ? '仍在导出中；可用 page_wait({kind:"text", value:"导出完成"}) 等待。'
            : '条件尚未满足：请先 page_extract 查看当前页面文本，或 page_observe 查看元素。',
      }
    }
    return {
      ok: true,
      kind,
      value,
      state: this.stateLabel(),
      text: this.pageText(),
      generation: this.generation,
      note: this.pageId === 'export' && this.phase === 'done' ? '结果已出现：用 page_extract 读取并 page_screenshot 截图确认。' : undefined,
    }
  }

  evaluate(args: Record<string, unknown>): Record<string, unknown> {
    const open = this.requireOpen()
    if (!open.ok) return { ...open }
    const script = typeof args.script === 'string' ? args.script : ''
    if (!script.trim()) return { ok: false, error: 'invalid_arguments', detail: 'page_evaluate 需要 script' }
    const page = this.page()!
    this.record('evaluate')
    let value: unknown = null
    if (/document\.title/.test(script)) value = page.title
    else if (/location\.(href|pathname)/.test(script)) value = page.url
    else if (/innerText|textContent|body/.test(script)) value = this.pageText()
    return { ok: true, value, state: this.stateLabel() }
  }

  tabs(args: Record<string, unknown>): Record<string, unknown> {
    const action = typeof args.action === 'string' ? args.action : ''
    if (!(VALID_TAB_ACTIONS as readonly string[]).includes(action)) {
      return { ok: false, error: 'invalid_action', detail: `不支持的 action：${action}`, allowedActions: [...VALID_TAB_ACTIONS] }
    }
    this.record('tabs', action)
    if (this.closed) return { ok: false, error: 'no_open_tabs', tabs: [] }
    const page = this.page()
    const tabs = page ? [{ id: 'tab-1', url: page.url, title: page.title, active: true }] : []
    if (action === 'list') return { ok: true, tabs }
    const pageId = typeof args.pageId === 'string' ? args.pageId : ''
    if (pageId !== 'tab-1') return { ok: false, error: 'unknown_tab', pageId, tabs }
    if (action === 'close') {
      this.closed = true
      this.record('close', 'tab-1')
      return { ok: true, closed: 'tab-1', tabs: [] }
    }
    return { ok: true, tabs }
  }

  close(): Record<string, unknown> {
    if (!this.pageId) return { ok: false, error: 'no_open_page' }
    this.closed = true
    this.record('close')
    return { ok: true, closed: true }
  }

  snapshot(): {
    pageId: 'index' | 'export' | 'help' | null
    phase: BrowserPhase
    closed: boolean
    state: string
    text: string
    elements: BrowserElement[]
    events: MockBrowserEvent[]
    screenshots: Array<{ index: number; page: string | null; state: string }>
    clicks: Array<{ page: string | null; elementId: string; name: string; state: string }>
    fills: Array<{ page: string | null; elementId: string; text: string }>
    waits: Array<{ kind: string; value: string; matched: boolean; state: string }>
    downloadedFiles: string[]
    datasetRows: BrowserDatasetRow[]
  } {
    return {
      pageId: this.pageId,
      phase: this.phase,
      closed: this.closed,
      state: this.stateLabel(),
      text: this.pageText(),
      elements: this.currentElements(),
      events: [...this.events],
      screenshots: [...this.screenshots],
      clicks: [...this.clicks],
      fills: [...this.fills],
      waits: [...this.waits],
      downloadedFiles: [...this.downloadedFiles],
      datasetRows: [...this.datasetRows],
    }
  }
}

export function browserPageEntries(): Array<{ path: string; url: string }> {
  return PAGE_DEFS.map((page) => ({ path: page.path, url: page.url }))
}
