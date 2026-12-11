/**
 * 元素拾取：页面内脚本 + 栈帧解析。
 *
 * 目标：用户在页面上点一个元素，我们给出「这个元素是谁 + 它是哪段代码渲染的」，
 * 这样用户就不必用「那个红色的价格」这种描述来指代同名元素。
 *
 * 三档信息（可靠度不同，必须如实区分，不能假装都拿得到）：
 * · 元素事实：选择器 / 标签 / 类名 / 文本 / 盒模型 —— 任何页面都有；
 * · 组件链：React fiber 的组件名 —— 任何 React 页面都有（生产构建会被压成单字母）；
 * · 源码位置：fiber 的 `_debugStack`（React 19 用 jsxDEV 的调用栈）——
 *   **只在开发模式成立**，生产构建里没有。
 *
 * 因此本模块只做「取原始事实」，不做「猜源码位置」：拿不到就是拿不到。
 */

import { describeError } from '@nioma/protocol'
import type { PickedElement } from '@nioma/protocol'

/** 注入到页面里的拾取器；返回 Promise，用户点选后 resolve 为原始事实。 */
export const PICKER_SCRIPT = String.raw`
(() => {
  const ROOT_ID = '__nioma_picker_root__'
  const existing = document.getElementById(ROOT_ID)
  if (existing) existing.remove()
  if (window.__niomaPickerCancel) {
    try { window.__niomaPickerCancel() } catch {}
  }

  const root = document.createElement('div')
  root.id = ROOT_ID
  // 覆盖层绝不能吃鼠标事件：吃掉了就选不到底下的元素。
  root.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;cursor:crosshair'
  const box = document.createElement('div')
  box.style.cssText =
    'position:fixed;border:2px solid #3b82f6;background:rgba(59,130,246,0.12);' +
    'border-radius:2px;pointer-events:none;transition:none;display:none'
  const tip = document.createElement('div')
  tip.style.cssText =
    'position:fixed;max-width:60vw;padding:3px 8px;border-radius:4px;background:#111;color:#fff;' +
    'font:12px/1.5 system-ui;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;' +
    'pointer-events:none;display:none'
  root.append(box, tip)
  document.documentElement.appendChild(root)

  // 先把 resolve 提到外层：finish 在 Promise 执行器外面定义，直接写 resolve 会
  // 抛 ReferenceError（而且是在点击回调里抛，表现为「点了没反应」）。
  let settle = null
  const resultPromise = new Promise((resolve) => {
    settle = resolve
  })

  const cleanup = () => {
    root.remove()
    window.removeEventListener('mousemove', onMove, true)
    window.removeEventListener('click', onClick, true)
    window.removeEventListener('keydown', onKey, true)
    window.__niomaPickerCancel = undefined
  }

  const describe = (el) => {
    if (!el || el.nodeType !== 1) return ''
    const id = el.id ? '#' + el.id : ''
    const cls = el.classList && el.classList.length ? '.' + [...el.classList].slice(0, 3).join('.') : ''
    return el.tagName.toLowerCase() + id + cls
  }

  let current = null

  const paint = (el) => {
    if (!el) {
      box.style.display = 'none'
      tip.style.display = 'none'
      return
    }
    const rect = el.getBoundingClientRect()
    box.style.display = 'block'
    box.style.left = rect.left + 'px'
    box.style.top = rect.top + 'px'
    box.style.width = rect.width + 'px'
    box.style.height = rect.height + 'px'
    tip.style.display = 'block'
    tip.textContent = describe(el)
    const tipTop = rect.top > 28 ? rect.top - 24 : rect.bottom + 6
    tip.style.left = Math.max(4, rect.left) + 'px'
    tip.style.top = tipTop + 'px'
  }

  const onMove = (event) => {
    const el = document.elementFromPoint(event.clientX, event.clientY)
    if (!el || el.closest('#' + ROOT_ID)) return
    current = el
    paint(el)
  }

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      cleanup()
      finish(null)
    }
  }

  /**
   * 稳定选择器：tag + class + 必要的 nth-of-type，遇到祖先 id 就把它当地基。
   *
   * 必须带 class：用户抱怨的正是「同名元素很多」，只给 tag 等于没定位。
   * class 最多取两个，再多选择器会长得没法读。
   */
  const selectorOf = (el) => {
    if (el.id) return '#' + CSS.escape(el.id)
    const parts = []
    let node = el
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      const tag = node.tagName.toLowerCase()
      const classes = node.classList ? [...node.classList].slice(0, 2) : []
      let part = tag + classes.map((name) => '.' + CSS.escape(name)).join('')

      const parent = node.parentElement
      if (parent) {
        // 同 tag 同 class 的兄弟才需要下标：只用 tag 计数会把 class 不同也算进去。
        const sameShape = [...parent.children].filter(
          (child) => child.tagName === node.tagName && child.className === node.className,
        )
        if (sameShape.length > 1) part += ':nth-of-type(' + (sameShape.indexOf(node) + 1) + ')'
      }
      parts.unshift(part)

      if (node.id) {
        parts[0] = '#' + CSS.escape(node.id)
        break
      }
      node = parent
    }
    return parts.join(' > ')
  }

  // React 把 fiber 挂在 DOM 节点上：__reactFiber$<random>。不依赖 DevTools hook。
  const fiberOf = (el) => {
    const key = Object.getOwnPropertyNames(el).find((name) => name.startsWith('__reactFiber$'))
    return key ? el[key] : null
  }

  const componentName = (fiber) => {
    const type = fiber && fiber.type
    if (!type) return null
    if (typeof type === 'string') return type
    return type.displayName || type.name || null
  }

  // 只保留源码栈帧：node_modules 里的 react 内部帧对定位没意义。
  const sourceFrames = (stack) => {
    const text = stack && typeof stack.stack === 'string' ? stack.stack : ''
    const frames = []
    for (const line of text.split('\n')) {
      const match = line.match(/\(?((?:https?|file):\/\/[^\s)]+?|\/[^\s)]+?):(\d+):(\d+)\)?$/)
      if (!match) continue
      const url = match[1]
      if (url.includes('node_modules') || url.includes('/.vite/deps/')) continue
      frames.push({ url, line: Number(match[2]), column: Number(match[3]) })
      if (frames.length >= 3) break
    }
    return frames
  }

  // Vue 3：实例挂在元素上，SFC 编译后 type.__file 是绝对源码路径（开发模式）。
  // 注意 vnode 上没有行列信息，所以 Vue 只能定位到文件级。
  const vueInfo = (el) => {
    const chain = []
    let file = null
    let instance = el.__vueParentComponent
    let depth = 0
    while (instance && depth < 20) {
      const type = instance.type
      const name = type && (type.__name || type.name)
      if (name && !chain.includes(name)) chain.push(name)
      if (!file && type && typeof type.__file === 'string') file = type.__file
      instance = instance.parent
      depth += 1
    }
    return { chain, file }
  }

  const collect = (el) => {
    const rect = el.getBoundingClientRect()
    const chain = []
    let sourceFramesFound = []
    let fiber = fiberOf(el)
    let depth = 0
    while (fiber && depth < 60) {
      const name = componentName(fiber)
      if (name && typeof name !== 'string' === false) {
        if (name && !/^[a-z]/.test(name) && !chain.includes(name)) chain.push(name)
      }
      if (sourceFramesFound.length === 0 && fiber._debugStack) {
        sourceFramesFound = sourceFrames(fiber._debugStack)
      }
      fiber = fiber.return
      depth += 1
    }

    // 不是 React 页面就试 Vue：两条链各自独立，谁也不假设对方存在。
    let vueFile = null
    if (chain.length === 0 && sourceFramesFound.length === 0) {
      const vue = vueInfo(el)
      for (const name of vue.chain) {
        if (!chain.includes(name)) chain.push(name)
      }
      vueFile = vue.file
    }

    // 样式来源：匹配当前元素的规则，反查它来自哪个样式表。
    // Vite 开发态把 CSS 注入成 <style data-vite-dev-id="绝对路径">，这就是源码位置。
    const styleSources = []
    try {
      for (const sheet of document.styleSheets) {
        let rules
        try { rules = sheet.cssRules } catch { continue }
        if (!rules) continue
        const owner = sheet.ownerNode
        const devId = owner && owner.getAttribute ? owner.getAttribute('data-vite-dev-id') : null
        const href = owner && owner.href ? owner.href : null
        const text = owner && owner.textContent ? owner.textContent : ''
        for (const rule of rules) {
          if (!rule.selectorText) continue
          let hit = false
          try { hit = el.matches(rule.selectorText) } catch { hit = false }
          if (!hit) continue
          let line = null
          if (text) {
            const index = text.indexOf(rule.selectorText)
            if (index >= 0) line = text.slice(0, index).split('\n').length
          }
          styleSources.push({ selector: rule.selectorText, devId, href, line })
          break
        }
      }
    } catch {}

    return {
      selector: selectorOf(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: el.classList ? [...el.classList] : [],
      role: el.getAttribute('role') || null,
      ariaLabel: el.getAttribute('aria-label') || null,
      text: (el.textContent || '').trim().slice(0, 120),
      box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      componentChain: chain.slice(0, 5),
      sourceFrames: sourceFramesFound,
      // Vue 只有文件没有行号：单独一个字段，别硬塞进 sourceFrames 冒充栈帧。
      vueFile,
      styleSources: styleSources.slice(0, 3),
      pageUrl: location.href,
      pageTitle: document.title,
    }
  }

  let settled = false
  const finish = (value) => {
    if (settled) return
    settled = true
    cleanup()
    if (settle) settle(value)
  }
  window.__niomaPickerCancel = () => finish(null)

  const onClick = (event) => {
    event.preventDefault()
    event.stopPropagation()
    const el = document.elementFromPoint(event.clientX, event.clientY)
    finish(el ? collect(el) : null)
  }

  window.addEventListener('mousemove', onMove, true)
  window.addEventListener('click', onClick, true)
  window.addEventListener('keydown', onKey, true)
  return resultPromise
})()
`

/** 页面里没点选时取消（Esc 或再点一次按钮）。 */
export const PICKER_CANCEL_SCRIPT = '(() => { if (window.__niomaPickerCancel) window.__niomaPickerCancel(); return true })()'

/**
 * 栈帧 URL → 可读的源码位置。
 *
 * 开发服务器给的地址形如 `http://localhost:5173/src/App.tsx?t=1796864293974`：
 * 去掉 origin 与查询串就是项目内路径。拿不到就返回 null —— 不猜。
 */
export function toSourceLocation(frame: { url: string; line: number; column: number } | undefined): PickedElement['source'] {
  if (!frame) return null
  let path: string
  try {
    const parsed = new URL(frame.url)
    if (parsed.protocol === 'file:') {
      path = decodeURIComponent(parsed.pathname)
    } else if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      // 开发服务器：路径就是项目内的源码路径（Vite/Next dev 都是这样）。
      path = decodeURIComponent(parsed.pathname)
    } else {
      return null
    }
  } catch {
    return null
  }
  // 打包产物里的路径（/assets/index-xxx.js）不是源码，别当成源码位置给用户。
  if (/\/(assets|dist|build)\/[^/]+\.(js|mjs|cjs)$/.test(path)) return null
  return { path, line: frame.line, column: frame.column }
}

/** 页面回传的原始事实 → 契约类型；顺手做一次防御性收敛。 */
export function normalizePickedElement(raw: unknown): PickedElement | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const selector = typeof record.selector === 'string' ? record.selector : ''
  if (!selector) return null
  const frames = Array.isArray(record.sourceFrames)
    ? record.sourceFrames.filter(
        (frame): frame is { url: string; line: number; column: number } =>
          typeof frame === 'object' &&
          frame !== null &&
          typeof (frame as Record<string, unknown>).url === 'string' &&
          typeof (frame as Record<string, unknown>).line === 'number',
      )
    : []
  const styleSources = Array.isArray(record.styleSources)
    ? record.styleSources.filter(
        (item): item is { selector: string; devId: string | null; href: string | null; line: number | null } =>
          typeof item === 'object' && item !== null,
      )
    : []

  // Vue 的 __file 是绝对路径且没有行号：file 级定位，line 给 0 表示「不知道具体行」。
  const vueFile = typeof record.vueFile === 'string' && record.vueFile ? record.vueFile : null
  const vueSource = vueFile ? { path: vueFile, line: 0, column: 0 } : null

  return {
    selector,
    tag: typeof record.tag === 'string' ? record.tag : '',
    id: typeof record.id === 'string' ? record.id : null,
    classes: Array.isArray(record.classes) ? record.classes.filter((item): item is string => typeof item === 'string') : [],
    role: typeof record.role === 'string' ? record.role : null,
    ariaLabel: typeof record.ariaLabel === 'string' ? record.ariaLabel : null,
    text: typeof record.text === 'string' ? record.text : '',
    box: (record.box as PickedElement['box']) ?? { x: 0, y: 0, width: 0, height: 0 },
    componentChain: Array.isArray(record.componentChain)
      ? record.componentChain.filter((item): item is string => typeof item === 'string')
      : [],
    source: toSourceLocation(frames[0]) ?? vueSource,
    styleSource: (() => {
      const first = styleSources[0]
      if (!first) return null
      const path = first.devId ?? first.href
      if (!path) return null
      let normalized = path
      try {
        normalized = decodeURIComponent(new URL(path).pathname)
      } catch {
        // devId 本来就是绝对路径，直接用它。
      }
      return { path: normalized, line: first.line }
    })(),
    pageUrl: typeof record.pageUrl === 'string' ? record.pageUrl : '',
    pageTitle: typeof record.pageTitle === 'string' ? record.pageTitle : '',
  }
}

/** 页面没有响应拾取时的统一错误。 */
export function pickTimeoutError(): Error {
  return new Error(describeError('PAGE_TIMEOUT', '等待页面点选超时'))
}

/**
 * 在页面上标注已选元素（支持多个，带序号）。
 *
 * 为什么需要标注：拾取时的高亮只跟着鼠标，点完就消失，面板上只剩一行选择器 ——
 * 用户分不清选的是哪一个；多选时更没法在消息里说「第 2 个改成红色」。
 *
 * 每次调用都**整体重绘**：标注集合由渲染层的草稿列表决定，这样删除某一条时
 * 序号会自动重排，不需要在主进程里维护增量状态。
 *
 * 覆盖层 `pointer-events: none`，不参与页面布局，也不在无障碍树里 ——
 * `page_observe` 不会把它当成页面元素。
 */
export function buildAnnotationsScript(
  items: ReadonlyArray<{ selector: string; label: string; note?: string }>,
): string {
  return `(() => {
  const ROOT_ID = '__nioma_annotation_root__'
  const previous = document.getElementById(ROOT_ID)
  if (previous) previous.remove()

  const items = ${JSON.stringify(items)}
  if (!Array.isArray(items) || items.length === 0) return 0

  const root = document.createElement('div')
  root.id = ROOT_ID
  root.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none'

  const marks = []
  items.forEach((item, index) => {
    const target = document.querySelector(item.selector)
    if (!target) return

    const outline = document.createElement('div')
    outline.style.cssText = 'position:fixed;border:2px solid #f59e0b;border-radius:3px;' +
      'box-shadow:0 0 0 2px rgba(245,158,11,0.25);pointer-events:none'

    // 批注优先：用户写了「改成红色」就显示批注，元素名只是兑底。
    // 太长的批注会盖住页面，截到 40 字符。
    const badgeText = (item.note && item.note.trim()) || item.label
    const badge = document.createElement('div')
    badge.textContent = String(index + 1) + ' · ' + badgeText.slice(0, 40)
    badge.style.cssText = 'position:fixed;max-width:240px;padding:2px 6px;border-radius:4px;' +
      'background:#f59e0b;color:#1a1a1a;font:11px/1.5 system-ui;font-weight:600;' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none'

    root.append(outline, badge)
    marks.push({ target, outline, badge })
  })

  document.documentElement.appendChild(root)

  const sync = () => {
    for (const mark of marks) {
      const rect = mark.target.getBoundingClientRect()
      mark.outline.style.left = rect.left + 'px'
      mark.outline.style.top = rect.top + 'px'
      mark.outline.style.width = rect.width + 'px'
      mark.outline.style.height = rect.height + 'px'
      mark.badge.style.left = rect.left + 'px'
      mark.badge.style.top = Math.max(0, rect.top - 20) + 'px'
    }
  }
  sync()
  // 页面滚动/改尺寸后重新对齐，否则标注会漂到别处。
  window.addEventListener('scroll', sync, true)
  window.addEventListener('resize', sync, true)
  return marks.length
})()`
}

/** 清除页面上的全部标注。 */
export const CLEAR_ANNOTATION_SCRIPT = '(() => { const root = document.getElementById("__nioma_annotation_root__"); if (root) root.remove(); return true })()'
