import { mentionToken, type MentionSource } from '@nioma/protocol'
import type { FileNode } from '@nioma/protocol'

/**
 * Token pattern for an @-mention right before the caret: an `@` that starts
 * a line or follows whitespace, followed by path characters. This is a
 * plain-text composer (no rich editor), so mentions are just typed tokens.
 * CJK text and full-width punctuation end a token, so a selection followed
 * immediately by 中文 never swallows the prose into the path.
 */
const MENTION_CHARS = String.raw`[^\s@\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]`
/** Before-caret pattern allows an empty value, so a bare `@` still opens the picker. */
const MENTION_BEFORE_CARET = new RegExp(String.raw`(?:^|\s)@(${MENTION_CHARS}*)$`)

/** All @tokens appearing anywhere in the composed text. */
const ALL_MENTIONS = new RegExp(String.raw`(?:^|\s)@(${MENTION_CHARS}+)`, 'g')

export interface FlatEntry {
  name: string
  /** 相对所属根的路径，用于展示（不含来源前缀）。 */
  path: string
  type: 'file' | 'dir'
  /** 该条目属于哪个根：绑定项目，还是会话生成目录。 */
  source: MentionSource
  /** 写进正文的 token：项目条目就是 path，生成文件带 `gen:` 前缀。 */
  token: string
}

/** Flatten a FileNode tree into `token -> entry` lookup + ordered list. */
export function flattenTree(
  nodes: FileNode[],
  source: MentionSource = 'project',
): { list: FlatEntry[]; byPath: Map<string, FlatEntry> } {
  const list: FlatEntry[] = []
  const byPath = new Map<string, FlatEntry>()

  const walk = (items: FileNode[]): void => {
    for (const node of items) {
      const entry: FlatEntry = {
        name: node.name,
        path: node.path,
        type: node.type,
        source,
        token: mentionToken(source, node.path),
      }
      list.push(entry)
      byPath.set(entry.token, entry)
      if (node.type === 'dir') walk(node.children ?? [])
    }
  }

  walk(nodes)
  return { list, byPath }
}

/** One flattened tree: ordered entries plus the token lookup. */
export interface FlatTree {
  list: FlatEntry[]
  byPath: Map<string, FlatEntry>
}

/**
 * Merge the trees the composer can address (bound project + session generated
 * directory). Token collisions keep the earlier group, so a project path wins
 * over a generated file that happens to share a relative path.
 */
export function mergeMentionTrees(groups: FlatTree[]): FlatTree {
  const list: FlatEntry[] = []
  const byPath = new Map<string, FlatEntry>()

  for (const group of groups) {
    for (const entry of group.list) {
      if (byPath.has(entry.token)) continue
      list.push(entry)
      byPath.set(entry.token, entry)
    }
  }

  return { list, byPath }
}

/** Extract the active mention query at `caret`, or null when not composing one. */
export function activeMentionQuery(text: string, caret: number): string | null {
  const span = spanningMention(text, caret)
  return span ? span.query : null
}

/** Locate the `@token` that ends exactly at `caret`; `at` is the @ offset. */
export function spanningMention(
  text: string,
  caret: number,
): { at: number; query: string } | null {
  const before = text.slice(0, caret)
  const match = MENTION_BEFORE_CARET.exec(before)
  if (!match) return null
  const query = match[1] ?? ''
  return { at: caret - query.length - 1, query }
}

/**
 * Trim to `limit` while keeping room for both sources: a big project tree must
 * never push every session-generated file out of the picker. Quotas follow the
 * hit ratio and every non-empty source keeps at least one slot.
 */
function quotaBySource(entries: FlatEntry[], limit: number): FlatEntry[] {
  if (entries.length <= limit) return entries
  const project = entries.filter((entry) => entry.source === 'project')
  const generated = entries.filter((entry) => entry.source === 'generated')
  // 只剩一个名额时无法两边都保底，按排名取第一个。
  if (limit < 2 || project.length === 0 || generated.length === 0) {
    return entries.slice(0, limit)
  }

  const generatedQuota = Math.max(1, Math.round((limit * generated.length) / entries.length))
  const projectQuota = Math.max(1, limit - generatedQuota)
  return [...project.slice(0, projectQuota), ...generated.slice(0, generatedQuota)]
}

/**
 * Candidate entries for a query.
 *
 * A query ending in `/` is a directory scope: only direct children are listed,
 * so `src/` behaves like opening a folder instead of dumping every descendant.
 * Otherwise prefix matches rank before substring matches. Matching runs on the
 * token, which is also what the composer text contains — a `gen:` token and a
 * project path can therefore never be confused.
 */
export function filterMentionCandidates(entries: FlatEntry[], query: string, limit = 50): FlatEntry[] {
  const normalized = query.trim().replace(/^\/+/, '')
  if (!normalized) return quotaBySource(entries, limit)

  if (normalized.endsWith('/')) {
    const scope = normalized.toLowerCase()
    const direct = entries.filter((entry) => {
      if (!entry.token.toLowerCase().startsWith(scope)) return false
      const rest = entry.token.slice(normalized.length)
      return rest.length > 0 && !rest.includes('/')
    })
    // Folders first, then names, so drilling reads like an opened directory.
    return quotaBySource(
      direct.slice().sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
        return a.name.localeCompare(b.name)
      }),
      limit,
    )
  }

  const lower = normalized.toLowerCase()
  const starts: FlatEntry[] = []
  const contains: FlatEntry[] = []
  for (const entry of entries) {
    const token = entry.token.toLowerCase()
    const path = entry.path.toLowerCase()
    // 前缀判断同时看 token 与 path：生成文件的 token 带 `gen:` 前缀，只看 token
    // 会让「按名字开头匹配」永远落空，只能降级成子串命中。
    if (token.startsWith(lower) || path.startsWith(lower)) starts.push(entry)
    else if (token.includes(lower) || path.includes(lower)) contains.push(entry)
  }
  return quotaBySource([...starts, ...contains], limit)
}

/**
 * 一个 token 看起来像「选过的文件却已失效」（带目录或扩展名），而不是普通文字。
 * 引用高亮与 resolveMentions 共用同一判断，否则两边对失效引用的看法会不一致。
 */
export function looksLikeStaleSelection(token: string): boolean {
  return token.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(token)
}

/**
 * Resolve every @token in the text against the project's entry map.
 * Unknown paths (typos after selection) are reported separately so the
 * composer can display them as broken chips instead of silently dropping.
 */
export function resolveMentions(
  text: string,
  byPath: Map<string, FlatEntry>,
): { resolved: FlatEntry[]; unknown: string[] } {
  const resolved: FlatEntry[] = []
  const unknown: string[] = []
  const seen = new Set<string>()

  for (const match of text.matchAll(ALL_MENTIONS)) {
    const token = match[1]
    if (!token) continue

    const entry = byPath.get(token)
    if (entry && !seen.has(entry.token)) {
      seen.add(entry.token)
      resolved.push(entry)
    } else if (!entry && !seen.has(token) && token.length > 0) {
      // Only surface tokens that clearly look like a selection gone stale
      // (contain a slash or an extension); bare words stay prose.
      if (looksLikeStaleSelection(token)) {
        seen.add(token)
        unknown.push(token)
      }
    }
  }

  return { resolved, unknown }
}

export interface MentionSpan {
  /** `@` 所在下标（不含前导空白）。 */
  start: number
  /** token 结束后的下标（不含）。 */
  end: number
  path: string
  /** 该路径在当前项目中是否存在。 */
  known: boolean
}

/**
 * 把文本里的 `@token` 全部定位出来，供输入框内联高亮使用。
 * 与 resolveMentions 共用同一套 token 规则，否则高亮与真正发出去的引用会不一致。
 */
export function mentionSpans(text: string, byPath: Map<string, FlatEntry>): MentionSpan[] {
  const spans: MentionSpan[] = []

  for (const match of text.matchAll(ALL_MENTIONS)) {
    const token = match[1]
    if (!token || match.index === undefined) continue
    // match[0] = 前导空白 + '@' + token，所以 @ 的下标是总长减去 token 长度再减 1。
    const start = match.index + match[0].length - token.length - 1
    spans.push({ start, end: start + 1 + token.length, path: token, known: byPath.has(token) })
  }

  return spans
}

/** Remove one `@path` mention (and its trailing space) from the text. */
export function removeMention(text: string, path: string): string {
  const pattern = new RegExp(`(^|\\s)@${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'g')
  return text.replace(pattern, ' ').replace(/ {2,}/g, ' ').trim()
}

/** Split a project-relative path into its folder part and final name. */
export function splitEntryPath(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf('/')
  if (at < 0) return { dir: '', name: path }
  return { dir: path.slice(0, at), name: path.slice(at + 1) }
}

/**
 * A trailing bare `@` is an editor artifact: Tab-continue seeds a new token so
 * the next pick needs no retyping. Dropping it keeps prose clean when the user
 * stops after one selection, Escapes, or sends without finishing the token.
 */
export function stripDanglingMention(text: string): string {
  return text.replace(/(^|\s)@$/, '$1')
}
