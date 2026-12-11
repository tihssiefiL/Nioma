import type { MentionSource } from '@nioma/protocol'
import type { FlatEntry } from './mentions'

/**
 * `@` 引用列表的树模型。
 *
 * 输入是 `flattenTree` 产出的 DFS 前序条目列表，输出是「当前应该画出来的行」。
 * 之所以先还原成树再摊成行，是因为列表必须靠缩进表达层级：平铺 + 右侧重复
 * 路径链（`internal` / `gin-demo/internal` / `gin-demo/internal/apierror`）看不出
 * 谁是谁的子项，也没法收起大目录。
 */
export interface MentionNode {
  entry: FlatEntry
  children: MentionNode[]
}

export interface MentionRow {
  entry: FlatEntry
  /** 缩进层级，0 为根层。 */
  depth: number
  hasChildren: boolean
  /** 目录当前是否展开；文件恒为 false。 */
  expanded: boolean
  /** 文件名中命中查询的区间，用于高亮；只作为上下文出现的行没有。 */
  match: { start: number; end: number } | null
  /** 自身没命中，只是为了给命中项保留层级而显示。 */
  context: boolean
}

export interface MentionRowsResult {
  rows: MentionRow[]
  /** 可显示的行超过上限，尾部被截断。 */
  truncated: boolean
}

/** 弹层一次最多画多少行：再多也看不完，限制 DOM 规模。 */
export const DEFAULT_MENTION_ROW_LIMIT = 200

interface MentionQuery {
  /** 路径前缀。`src/ma` 的 scope 是 `src`。 */
  scope: string
  /** 名称/路径片段。`src/` 这种以斜杠结尾的查询 term 为空。 */
  term: string
  /** `gen:` 前缀限定只在会话生成目录里找。 */
  source: MentionSource | null
}

/**
 * 把 DFS 前序的扁平列表还原成树。层级由路径段数决定，所以不需要额外的
 * children 字段，也不会因为条目被过滤掉而错位。
 */
export function buildMentionForest(list: FlatEntry[]): MentionNode[] {
  const roots: MentionNode[] = []
  const stack: Array<{ node: MentionNode; depth: number }> = []

  for (const entry of list) {
    const depth = entry.path.split('/').length
    const node: MentionNode = { entry, children: [] }
    while (stack.length > 0 && (stack[stack.length - 1]?.depth ?? 0) >= depth) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent) parent.node.children.push(node)
    else roots.push(node)
    stack.push({ node, depth })
  }

  return roots
}

/**
 * 拆分查询。`src/lib/` 是「打开 src/lib」——scope 为 `src/lib`、term 为空；
 * `src/ma` 是「在 src 里找 ma」；`gen:reports/` 限定会话生成目录。
 */
export function parseMentionQuery(query: string): MentionQuery {
  let normalized = query.trim().replace(/^\/+/, '')
  let source: MentionSource | null = null
  if (normalized.startsWith('gen:')) {
    source = 'generated'
    normalized = normalized.slice('gen:'.length)
  }
  if (!normalized) return { scope: '', term: '', source }
  if (normalized.endsWith('/')) {
    return { scope: normalized.slice(0, -1), term: '', source }
  }
  const cut = normalized.lastIndexOf('/')
  if (cut < 0) return { scope: '', term: normalized, source }
  return { scope: normalized.slice(0, cut), term: normalized.slice(cut + 1), source }
}

function inScope(entry: FlatEntry, scope: string): boolean {
  if (!scope) return true
  return entry.path === scope || entry.path.startsWith(`${scope}/`)
}

function nameHitSpan(entry: FlatEntry, term: string): { start: number; end: number } | null {
  if (!term) return null
  const at = entry.name.toLowerCase().indexOf(term.toLowerCase())
  return at < 0 ? null : { start: at, end: at + term.length }
}

/**
 * 命中判断只看名称，不看完整路径：路径参与匹配时，任何命中的目录都会把整棵
 * 子树一并算成命中（`gin` → 整个仓库），树又退化成平铺。想按路径收窄就写在
 * 斜杠前面（`internal/conf`），那部分由 scope 承担。
 */
function rowMatches(entry: FlatEntry, query: MentionQuery): boolean {
  if (query.source && entry.source !== query.source) return false
  if (!inScope(entry, query.scope)) return false
  if (!query.term) return true
  return entry.name.toLowerCase().includes(query.term.toLowerCase())
}

interface RowBuilder {
  rows: MentionRow[]
  limit: number
  /** 命中但与上限无关的总行数，用于告诉用户被截断了多少。 */
  total: number
  truncated: boolean
}

function pushRow(builder: RowBuilder, row: MentionRow): void {
  builder.total += 1
  if (builder.rows.length < builder.limit) builder.rows.push(row)
  else builder.truncated = true
}

/** 浏览态：只展开用户点开过的目录。 */
function walkBrowse(
  nodes: MentionNode[],
  depth: number,
  builder: RowBuilder,
  expanded: ReadonlySet<string>,
  source: MentionSource | null,
): void {
  for (const node of nodes) {
    if (source && node.entry.source !== source) continue
    const hasChildren = node.children.length > 0
    const open = hasChildren && expanded.has(node.entry.token)
    pushRow(builder, {
      entry: node.entry,
      depth,
      hasChildren,
      expanded: open,
      match: null,
      context: false,
    })
    if (open) walkBrowse(node.children, depth + 1, builder, expanded, source)
  }
}

function subtreeHasMatch(
  node: MentionNode,
  query: MentionQuery,
  memo: Map<MentionNode, boolean>,
): boolean {
  const cached = memo.get(node)
  if (cached !== undefined) return cached
  const hit =
    rowMatches(node.entry, query) ||
    node.children.some((child) => subtreeHasMatch(child, query, memo))
  memo.set(node, hit)
  return hit
}

/**
 * 搜索态：命中的行 + 它的祖先链。祖先必须展开才看得见命中项，所以这一态
 * 下祖先恒视为展开；命中目录只在子项也命中时铺开，否则仍可手动展开。
 */
function walkSearch(
  nodes: MentionNode[],
  depth: number,
  builder: RowBuilder,
  query: MentionQuery,
  expanded: ReadonlySet<string>,
  memo: Map<MentionNode, boolean>,
  source: MentionSource | null,
): void {
  for (const node of nodes) {
    if (source && node.entry.source !== source) continue
    const hit = rowMatches(node.entry, query)
    const descendant = node.children.some((child) => subtreeHasMatch(child, query, memo))
    if (!hit && !descendant) continue

    const hasChildren = node.children.length > 0
    // 以斜杠结尾的查询（`src/`）等价于「打开这个目录」：它自己铺开一层。
    // 命中的目录只有在子项也命中时才铺开（`conf` → `config/config.go`），
    // 否则保持收着，避免一个大目录被一次查询整片倒出来。
    const scopeRoot = query.term === '' && node.entry.path === query.scope
    const open =
      hasChildren &&
      (hit
        ? scopeRoot || (query.term !== '' && descendant) || expanded.has(node.entry.token)
        : true)

    pushRow(builder, {
      entry: node.entry,
      depth,
      hasChildren,
      expanded: open,
      match: hit ? nameHitSpan(node.entry, query.term) : null,
      context: !hit,
    })
    if (open) walkSearch(node.children, depth + 1, builder, query, expanded, memo, source)
  }
}

/**
 * 当前该画的行。查询为空是浏览态（按展开集铺开），否则是搜索态（命中项 +
 * 祖先上下文，跨层级一起给出，不必逐层点开）。
 */
export function mentionRows(
  forest: MentionNode[],
  options: {
    query: string
    expanded?: ReadonlySet<string>
    limit?: number
  },
): MentionRowsResult {
  const limit = options.limit ?? DEFAULT_MENTION_ROW_LIMIT
  if (limit <= 0) return { rows: [], truncated: false }

  const expanded = options.expanded ?? new Set<string>()
  const query = parseMentionQuery(options.query)
  const builder: RowBuilder = { rows: [], limit, total: 0, truncated: false }

  if (!query.scope && !query.term) {
    walkBrowse(forest, 0, builder, expanded, query.source)
  } else {
    walkSearch(forest, 0, builder, query, expanded, new Map(), query.source)
  }

  return { rows: builder.rows, truncated: builder.truncated }
}

/** 当前行上方最近的祖先行；没有则 -1。 */
export function parentRowIndex(rows: MentionRow[], index: number): number {
  const current = rows[index]
  if (!current) return -1
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const row = rows[cursor]
    if (row && row.depth < current.depth) return cursor
  }
  return -1
}

/** 展开的目录行紧接着的第一行子项；未展开或没有子项则 -1。 */
export function childRowIndex(rows: MentionRow[], index: number): number {
  const current = rows[index]
  if (!current?.expanded) return -1
  const next = rows[index + 1]
  return next && next.depth > current.depth ? index + 1 : -1
}
