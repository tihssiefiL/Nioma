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
  path: string
  type: 'file' | 'dir'
}

/** Flatten a FileNode tree into `path -> entry` lookup + ordered list. */
export function flattenTree(nodes: FileNode[]): { list: FlatEntry[]; byPath: Map<string, FlatEntry> } {
  const list: FlatEntry[] = []
  const byPath = new Map<string, FlatEntry>()

  const walk = (items: FileNode[]): void => {
    for (const node of items) {
      if (node.type === 'dir') {
        list.push({ name: node.name, path: node.path, type: 'dir' })
        byPath.set(node.path, { name: node.name, path: node.path, type: 'dir' })
        walk(node.children ?? [])
      } else {
        list.push({ name: node.name, path: node.path, type: 'file' })
        byPath.set(node.path, { name: node.name, path: node.path, type: 'file' })
      }
    }
  }

  walk(nodes)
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

/** Candidate entries for a query: folders matching as path prefixes rank first. */
export function filterMentionCandidates(entries: FlatEntry[], query: string, limit = 50): FlatEntry[] {
  const normalized = query.trim().replace(/^\/+/, '')
  if (!normalized) return entries.slice(0, limit)

  const lower = normalized.toLowerCase()
  const starts: FlatEntry[] = []
  const contains: FlatEntry[] = []
  for (const entry of entries) {
    const path = entry.path.toLowerCase()
    if (entry.path.startsWith(normalized) || path.startsWith(lower)) starts.push(entry)
    else if (path.includes(lower)) contains.push(entry)
  }
  return [...starts, ...contains].slice(0, limit)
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
    if (entry && !seen.has(entry.path)) {
      seen.add(entry.path)
      resolved.push(entry)
    } else if (!entry && !seen.has(token) && token.length > 0) {
      // Only surface tokens that clearly look like a selection gone stale
      // (contain a slash or an extension); bare words stay prose.
      if (token.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(token)) {
        seen.add(token)
        unknown.push(token)
      }
    }
  }

  return { resolved, unknown }
}

/** Remove one `@path` mention (and its trailing space) from the text. */
export function removeMention(text: string, path: string): string {
  const pattern = new RegExp(`(^|\\s)@${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'g')
  return text.replace(pattern, ' ').replace(/ {2,}/g, ' ').trim()
}
