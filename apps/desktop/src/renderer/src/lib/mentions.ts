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
const ALL_MENTIONS = new RegExp(String.raw`(?:^|\s)@(?:【([^】\r\n]+)】|(${MENTION_CHARS}+))`, 'g')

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
/** 只看光标前一小段：长文本粘贴后逐键扫描全文会明显卡顿；token 本身有界。 */
const MENTION_SCAN_WINDOW = 512

export function spanningMention(
  text: string,
  caret: number,
): { at: number; query: string } | null {
  if (caret <= 0 || caret > text.length) return null
  const windowStart = Math.max(0, caret - MENTION_SCAN_WINDOW)
  const before = text.slice(windowStart, caret)
  const match = MENTION_BEFORE_CARET.exec(before)
  if (!match) return null
  const query = match[1] ?? ''
  const at = caret - query.length - 1
  if (query.length >= MENTION_SCAN_WINDOW) return null
  return { at, query }
}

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
    const token = match[1] ?? match[2]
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
    const token = match[1] ?? match[2]
    if (!token || match.index === undefined) continue
    // match[0] = 前导空白 + '@' + token，所以 @ 的下标是总长减去 token 长度再减 1。
    const start = match.index + match[0].indexOf('@')
    spans.push({ start, end: match.index + match[0].length, path: token, known: byPath.has(token) })
  }

  return spans
}

/**
 * 把一枚引用当成一个整体来移动光标：在药丸内部或末尾按方向键，直接跳到它
 * 的边界，而不是一个字符一个字符地穿过 `HelloWorld.vue`。返回 null 表示这里
 * 不该接管，交给浏览器正常移动。
 *
 * 只接管真正画成药丸的 token（已知引用，或看起来是引用却已失效的路径），
 * 普通文字里的 `@词` 不是药丸，不该被当成一块跳过去。
 */
export function mentionCaretStep(
  spans: MentionSpan[],
  caret: number,
  direction: -1 | 1,
): number | null {
  for (const span of spans) {
    if (!span.known && !looksLikeStaleSelection(span.path)) continue
    if (direction === -1) {
      // 在药丸内部或末尾：退到它的开头（`@` 之前）。
      if (caret > span.start && caret <= span.end) return span.start
      continue
    }
    // 在药丸内部或开头：进到它的末尾（最后一个字符之后）。
    if (caret >= span.start && caret < span.end) return span.end
  }
  return null
}

/** Remove one `@path` mention (and its trailing space) from the text. */
export function removeMention(text: string, path: string): string {
  const pattern = new RegExp(`(^|\\s)@${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'g')
  return text.replace(pattern, ' ').replace(/ {2,}/g, ' ').trim()
}

/**
 * A trailing bare `@` is an editor artifact: Tab-continue seeds a new token so
 * the next pick needs no retyping. Dropping it keeps prose clean when the user
 * stops after one selection, Escapes, or sends without finishing the token.
 */
export function stripDanglingMention(text: string): string {
  return text.replace(/(^|\s)@$/, '$1')
}

export function formatProjectMention(token: string): string {
  return new RegExp('^' + MENTION_CHARS + '+$').test(token) ? '@' + token : '@【' + token + '】'
}
