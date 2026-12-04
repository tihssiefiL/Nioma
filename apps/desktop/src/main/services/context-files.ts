import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { ContextFile, FileNode } from '@nioma/protocol'
import type { FileService } from './file-service'
import { assertInsideGrant, toReal } from './workspace'

/** Prompt bytes cap per referenced file; larger files are cut short. */
const MAX_FILE_CONTENT_BYTES = 64_000
/** Row cap for a rendered directory tree. */
const MAX_TREE_ROWS = 400
/** Placeholder used for binary or unreadable entries. */
const UNREADABLE_PLACEHOLDER = '（二进制文件，未注入内容）'

function renderTree(node: FileNode, prefix: string, rows: string[]): void {
  for (const child of node.children ?? []) {
    if (rows.length >= MAX_TREE_ROWS) return
    if (child.type === 'dir') {
      rows.push(`${prefix}${child.name}/`)
      renderTree(child, `${prefix}${child.name}/`, rows)
    } else {
      rows.push(`${prefix}${child.name}`)
    }
  }
}

function findNode(nodes: FileNode[], dirPath: string): FileNode | null {
  const target = dirPath.replace(/^\.\//, '').replace(/\/+$/, '')
  for (const node of nodes) {
    if (node.path === target) return node
    if (node.type === 'dir') {
      const found = findNode(node.children ?? [], dirPath)
      if (found) return found
    }
  }
  return null
}

/**
 * Resolve relative paths (from @-mentions or the project's persistent
 * reference list) into prompt-injectable ContextFiles. Paths must stay inside
 * the project root; unreadable entries degrade to a placeholder instead of
 * failing the whole turn.
 */
export function loadContextFiles(
  projectRoot: string,
  relPaths: string[],
  files: FileService,
): ContextFile[] {
  const root = toReal(projectRoot)
  const grant = { root, mode: 'read' as const, source: 'project' as const, grantedAt: Date.now() }
  const result: ContextFile[] = []

  const seen = new Set<string>()
  for (const relPath of relPaths) {
    const path = relPath.replace(/^\.\//, '').trim()
    if (!path || seen.has(path)) continue
    seen.add(path)

    const absolute = join(root, path)
    try {
      assertInsideGrant(absolute, [grant])
      if (!existsSync(absolute)) {
        result.push({ path, kind: 'file', content: '（文件不存在）', truncated: false })
        continue
      }

      const stat = lstatSync(absolute)
      if (stat.isDirectory()) {
        const node = findNode(files.list(root), path)
        if (!node) {
          result.push({ path, kind: 'dir', content: '（空目录）', truncated: false })
          continue
        }
        const rows: string[] = []
        renderTree(node, '', rows)
        result.push({
          path,
          kind: 'dir',
          content: rows.slice(0, MAX_TREE_ROWS).join('\n'),
          truncated: rows.length >= MAX_TREE_ROWS,
        })
      } else if (stat.isFile()) {
        const preview = files.read(root, path)
        if (preview.binary) {
          result.push({ path, kind: 'file', content: UNREADABLE_PLACEHOLDER, truncated: false })
        } else {
          const truncated = preview.content.length > MAX_FILE_CONTENT_BYTES
          result.push({
            path,
            kind: 'file',
            content: truncated
              ? preview.content.slice(0, MAX_FILE_CONTENT_BYTES)
              : preview.content,
            truncated: truncated || preview.truncated,
          })
        }
      }
    } catch {
      // Out-of-root paths and read errors degrade to a visible placeholder.
      result.push({ path, kind: 'file', content: '（无法读取该路径）', truncated: false })
    }
  }

  return result
}
