/**
 * 页面能力的纯策略：URL 规范化、观察预算、无障碍树候选筛选、参数钳制。
 *
 * 这里不 import Electron，也不碰任何 `webContents` —— 全部可以在 vitest 里
 * 直接跑。真正发 CDP 命令的部分在 `ipc/electron-page-session.ts`。
 */

import { describeError, PAGE_LIMITS, type PageObservationCounts, type PageViewport } from '@nioma/protocol'

/** 可交互的无障碍角色：这些节点优先占用观察预算。 */
const INTERACTIVE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
])

/** 没有名字也要保留的角色：图标按钮、空输入框只有靠它们才能被找到。 */
const NAMELESS_ALLOWED_ROLES = new Set(['button', 'textbox', 'link', 'checkbox', 'combobox'])

export interface PageAxCandidate {
  backendNodeId: number
  role: string
  name: string
  editable: boolean
}

export interface PageSelection<T> {
  selected: T[]
  counts: PageObservationCounts
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/** CDP 的 AX 节点把值包一层 `{ type, value }`，这里只取值不看类型。 */
function axValue(node: Record<string, unknown>, key: string): unknown {
  const field = asRecord(node[key])
  return field ? field.value : undefined
}

function axText(node: Record<string, unknown>, key: string): string {
  const value = axValue(node, key)
  return typeof value === 'string' ? value.trim() : ''
}

/** `editable` 属性的值是 'plaintext' / 'richtext'，不可编辑时缺失或为 false。 */
function axEditable(node: Record<string, unknown>): boolean {
  const properties = node.properties
  if (!Array.isArray(properties)) return false
  for (const item of properties) {
    const property = asRecord(item)
    if (!property || property.name !== 'editable') continue
    const value = asRecord(property.value)?.value
    if (typeof value === 'string') return value !== '' && value !== 'false'
    return value === true
  }
  return false
}

/**
 * 把一棵 CDP `Accessibility.getFullAXTree` 节点解析成候选。
 *
 * 返回 null 表示这个节点对模型没有操作价值：没有 backendNodeId（拿不到坐标）、
 * 没有角色，或者既没名字又不可编辑又不属于可保留角色的装饰性节点。
 */
export function readAxCandidate(node: unknown): PageAxCandidate | null {
  const record = asRecord(node)
  if (!record) return null

  const rawId = record.backendDOMNodeId
  if (typeof rawId !== 'number' || !Number.isFinite(rawId) || rawId <= 0) return null

  const role = axText(record, 'role').toLowerCase()
  if (!role) return null

  const editable = axEditable(record)
  const rawName = axText(record, 'name')
  if (!rawName && !editable && !NAMELESS_ALLOWED_ROLES.has(role)) return null

  return {
    backendNodeId: rawId,
    role,
    name: rawName.slice(0, pageElementNameLimit(role)),
    editable,
  }
}

export function isInteractiveRole(role: string): boolean {
  return INTERACTIVE_ROLES.has(role.toLowerCase())
}

/** 交互元素的名字留长一点（按钮文案常常带完整动作），上下文元素截短。 */
export function pageElementNameLimit(role: string): number {
  return isInteractiveRole(role) ? PAGE_LIMITS.interactiveNameChars : PAGE_LIMITS.nameChars
}

/**
 * 观察预算分配：可交互元素优先占 2/3，剩余额度补给语义上下文。
 *
 * 顺序保持原始 AX 顺序，只做取舍不做重排 —— 模型靠顺序理解页面结构，
 * 按角色分组会让它误判层级。
 */
export function prioritizePageCandidates<T extends { role: string; editable?: boolean }>(
  candidates: readonly T[],
  maxElements: number,
): PageSelection<T> {
  const limit = resolveObserveMaxElements(maxElements)
  const interactiveLimit = Math.ceil(limit * (2 / 3))
  const interactive: T[] = []
  const context: T[] = []

  for (const candidate of candidates) {
    if (candidate.editable === true || isInteractiveRole(candidate.role)) interactive.push(candidate)
    else context.push(candidate)
  }

  const selectedInteractive = interactive.slice(0, interactiveLimit)
  const selectedContext = context.slice(0, Math.max(0, limit - selectedInteractive.length))

  // 保持原始顺序：用下标集合过滤，而不是拼接两个分组。
  const keep = new Set([...selectedInteractive, ...selectedContext])
  const selected = candidates.filter((candidate) => keep.has(candidate))

  return {
    selected,
    counts: {
      candidates: candidates.length,
      interactive: selectedInteractive.length,
      context: selectedContext.length,
    },
  }
}

export function resolveObserveMaxElements(requested?: number): number {
  if (requested === undefined) return PAGE_LIMITS.observeElements
  if (!Number.isFinite(requested)) throw new Error('maxElements 必须是有限数字。')
  return Math.max(
    PAGE_LIMITS.observeElementsMin,
    Math.min(PAGE_LIMITS.observeElementsMax, Math.floor(requested)),
  )
}

export function resolveViewport(viewport?: Partial<PageViewport>): PageViewport {
  const width = Number.isFinite(viewport?.width) ? Math.floor(viewport?.width ?? 0) : 0
  const height = Number.isFinite(viewport?.height) ? Math.floor(viewport?.height ?? 0) : 0
  return {
    width: Math.max(320, Math.min(2560, width || 1280)),
    height: Math.max(240, Math.min(1600, height || 900)),
  }
}

export function clampExtractChars(requested?: number): number {
  if (requested === undefined) return PAGE_LIMITS.extractChars
  if (!Number.isFinite(requested)) return PAGE_LIMITS.extractChars
  return Math.max(200, Math.min(PAGE_LIMITS.extractChars, Math.floor(requested)))
}

export function clampFillChars(text: string): string {
  if (text.length > PAGE_LIMITS.fillChars) {
    throw new Error(describeError('PAGE_OUTPUT_TOO_LARGE', `单次输入不能超过 ${PAGE_LIMITS.fillChars} 个字符`))
  }
  return text
}

export function clampScrollDelta(deltaY: number): number {
  if (!Number.isFinite(deltaY)) throw new Error('deltaY 必须是有限数字。')
  return Math.max(-PAGE_LIMITS.scrollDelta, Math.min(PAGE_LIMITS.scrollDelta, Math.round(deltaY)))
}

export function resolveFindMaxResults(requested?: number): number {
  if (requested === undefined) return 20
  if (!Number.isInteger(requested) || requested < 1 || requested > 50) {
    throw new Error('maxResults 必须是 1 到 50 的整数。')
  }
  return requested
}

export function resolveWaitTimeout(requested?: number): number {
  if (requested === undefined) return 10_000
  if (!Number.isFinite(requested)) throw new Error('timeoutMs 必须是有限数字。')
  return Math.max(250, Math.min(30_000, Math.floor(requested)))
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const ipv6 = host.replace(/^\[/, '').replace(/\]$/, '')
  if (ipv6 === '::1') return true
  return /^127\./.test(host)
}

/**
 * 地址栏语义：裸域名按 HTTPS 打开，本机地址按 HTTP 打开。
 *
 * 与 `web_fetch` 的差别是这里放行回环地址 —— 前端项目的 dev server 就在本机，
 * 拒绝它等于这个功能没法验收。仍然只允许 http/https。
 */
export function normalizePageUrl(input: string): string {
  const value = input.trim()
  if (!value) throw new Error(describeError('PAGE_INVALID_URL', '地址不能为空'))

  if (value.startsWith('//')) return `https:${value}`

  // 地址栏输入：host:port（域名/IPv4）或 [IPv6]:port。
  // 必须先于协议判断：`localhost:5173` 的 `localhost:` 长得就像 scheme，
  // 先判协议会把整个输入原样返回，地址栏语义就丢了。
  const hostPort = /^(?:\[[0-9a-f:.]+\]|[^/?#:\s]+):(\d{1,5})(?:[/?#]|$)/i.exec(value)
  if (hostPort) {
    const port = hostPort[1]
    let candidate: URL
    try {
      candidate = new URL(`http://${value}`)
    } catch {
      throw new Error(describeError('PAGE_INVALID_URL', value))
    }
    if (port === '443') return `https://${value}`
    return isLoopbackHost(candidate.hostname) ? `http://${value}` : `https://${value}`
  }

  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return value

  try {
    const candidate = new URL(`http://${value}`)
    return isLoopbackHost(candidate.hostname) ? `http://${value}` : `https://${value}`
  } catch {
    throw new Error(describeError('PAGE_INVALID_URL', value))
  }
}

/** 只允许 http/https；`file://`、`javascript:`、`data:` 一律拒绝。 */
export function assertPageUrl(input: string): string {
  const normalized = normalizePageUrl(input)
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    throw new Error(describeError('PAGE_INVALID_URL', normalized))
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(describeError('PAGE_INVALID_URL', `不支持的协议 ${parsed.protocol}`))
  }
  return parsed.toString()
}

/** 导航守卫用：页面内跳转允许 http/https，也允许 about:blank（初始空白页）。 */
export function isAllowedPageNavigation(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
