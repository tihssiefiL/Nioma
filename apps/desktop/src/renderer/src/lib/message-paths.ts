import type { SessionReference } from '@nioma/protocol'
import { mentionSpans, type FlatEntry } from './mentions'

export interface MessagePath {
  name: string
  path: string
  type: 'file' | 'dir'
  source: 'project' | 'generated' | 'reference'
  referenceId?: string
}

export function messagePaths(text: string, byPath: Map<string, FlatEntry>, external: Map<string, MessagePath>) {
  const matches: Array<{ start: number; end: number; entry: MessagePath }> = []
  for (const span of mentionSpans(text, byPath)) {
    const entry = byPath.get(span.path)
    if (entry) matches.push({ start: span.start, end: span.end, entry })
  }
  for (const match of text.matchAll(quotedPaths)) {
    const entry = external.get(match[0])
    if (entry) matches.push({ start: match.index, end: match.index + match[0].length, entry })
  }
  const parts: (string | MessagePath)[] = []
  let cursor = 0
  for (const { start, end, entry } of matches.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (start < cursor) continue
    if (cursor < start) parts.push(text.slice(cursor, start))
    parts.push(entry)
    cursor = end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

const quotedPaths = /@"(?:[^"\\]|\\.)*"/g

/** 仅匹配本会话已有引用。正文中的任意绝对路径不能成为新的授权。 */
export async function externalMessagePaths(sessionId: string, text: string, roots: SessionReference[]) {
  const result = new Map<string, MessagePath>()
  for (const token of new Set(text.match(quotedPaths))) {
    let path: string
    try { path = JSON.parse(token.slice(1)) } catch { continue }
    const root = roots.find(item => item.path === path) ??
      roots.find(item => item.kind === 'dir' && path.startsWith(item.path + '/'))
    if (!root || root.available === false || root.permissions?.readable === false) continue
    const sub = path.slice(root.path.length + 1)
    if (!sub) {
      result.set(token, { source: 'reference', referenceId: root.id, path: '', type: root.kind, name: root.name })
    } else if (!sub.split(/[\\/]/).some(part => !part || part === '..' || part === '.')) {
      const parent = sub.slice(0, Math.max(0, sub.lastIndexOf('/')))
      const entries = await window.nioma.references.tree(sessionId, root.id, parent).catch(() => [])
      const entry = entries.find(item => item.path === sub)
      if (entry) result.set(token, { source: 'reference', referenceId: root.id, path: sub, type: entry.type, name: entry.name })
    }
  }
  return result
}
