import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { parseMention } from '@nioma/protocol'
import type { ContextFile, FileNode } from '@nioma/protocol'
import type { FileService } from './file-service'
import { assertInsideGrant, toReal, type WorkspaceGrant } from './workspace'

/** Prompt bytes cap per referenced file; larger files are cut short. */
const MAX_FILE_CONTENT_BYTES = 64_000
/** Row cap for a rendered directory tree. */
const MAX_TREE_ROWS = 400
/** Placeholder used for binary or unreadable entries. */
const UNREADABLE_PLACEHOLDER = '（二进制文件，未注入内容）'
/** Placeholder for an `@gen:` mention when the session has no generated root. */
const MISSING_GENERATED_ROOT = '（该会话没有可用的生成目录）'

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
 * Load one path under `root`. `displayPath` is what the prompt shows: the
 * project entries keep their relative path, while session-generated files
 * carry their absolute path so the model does not mistake them for project
 * files (the agent cwd is the project root).
 */
function loadRelative(
  root: string,
  grant: WorkspaceGrant,
  relPath: string,
  displayPath: string,
  files: FileService,
): ContextFile {
  const absolute = join(root, relPath)
  try {
    assertInsideGrant(absolute, [grant])
    if (!existsSync(absolute)) {
      return { path: displayPath, kind: 'file', content: '（文件不存在）', truncated: false }
    }

    const stat = lstatSync(absolute)
    if (stat.isDirectory()) {
      const node = findNode(files.list(root), relPath)
      if (!node) {
        return { path: displayPath, kind: 'dir', content: '（空目录）', truncated: false }
      }
      const rows: string[] = []
      renderTree(node, '', rows)
      return {
        path: displayPath,
        kind: 'dir',
        content: rows.slice(0, MAX_TREE_ROWS).join('\n'),
        truncated: rows.length >= MAX_TREE_ROWS,
      }
    }

    if (!stat.isFile()) {
      return { path: displayPath, kind: 'file', content: '（无法读取该路径）', truncated: false }
    }
    const preview = files.read(root, relPath)
    if (preview.binary) {
      return { path: displayPath, kind: 'file', content: UNREADABLE_PLACEHOLDER, truncated: false }
    }
    const truncated = preview.content.length > MAX_FILE_CONTENT_BYTES
    return {
      path: displayPath,
      kind: 'file',
      content: truncated ? preview.content.slice(0, MAX_FILE_CONTENT_BYTES) : preview.content,
      truncated: truncated || preview.truncated,
    }
  } catch {
    // Out-of-root paths and read errors degrade to a visible placeholder.
    return { path: displayPath, kind: 'file', content: '（无法读取该路径）', truncated: false }
  }
}

/**
 * The two roots an `@` token can address. `projectRoot` backs bare tokens and
 * `generatedRoot` backs `gen:` tokens; the latter is absent for sessions that
 * never produced files.
 */
export interface MentionRoots {
  projectRoot: string
  generatedRoot?: string
}

/**
 * Resolve `@`-mentioned paths (from the project or the session's generated
 * directory) into prompt-injectable ContextFiles. Paths must stay inside the
 * root they name; unreadable entries degrade to a placeholder instead of
 * failing the whole turn.
 */
export function loadMentionFiles(
  roots: MentionRoots,
  tokens: string[],
  files: FileService,
): ContextFile[] {
  const projectRoot = toReal(roots.projectRoot)
  const projectGrant: WorkspaceGrant = {
    root: projectRoot,
    mode: 'read',
    source: 'project',
    grantedAt: Date.now(),
  }
  const generatedRoot = roots.generatedRoot ? toReal(roots.generatedRoot) : null
  const generatedGrant: WorkspaceGrant | null = generatedRoot
    ? { root: generatedRoot, mode: 'read', source: 'session-attachment', grantedAt: Date.now() }
    : null

  const result: ContextFile[] = []
  const seen = new Set<string>()

  for (const token of tokens) {
    const { source, path: rawPath } = parseMention(token)
    const path = rawPath.replace(/^\.\//, '').trim()
    if (!path) continue

    const key = `${source}\u0000${path}`
    if (seen.has(key)) continue
    seen.add(key)

    if (source === 'project') {
      result.push(loadRelative(projectRoot, projectGrant, path, path, files))
      continue
    }

    if (!generatedRoot || !generatedGrant) {
      result.push({ path: token, kind: 'file', content: MISSING_GENERATED_ROOT, truncated: false })
      continue
    }

    // Show the absolute path: a bare `reports/out.md` would read as a project
    // path, while the agent's cwd is the project root.
    let displayPath = token
    try {
      displayPath = assertInsideGrant(join(generatedRoot, path), [generatedGrant]).absolute
    } catch {
      // Escaping paths keep the token so the model still sees what was asked.
    }
    result.push(loadRelative(generatedRoot, generatedGrant, path, displayPath, files))
  }

  return result
}

/**
 * Resolve project-relative paths (from the project's persistent reference
 * list) into prompt-injectable ContextFiles. Paths must stay inside the project
 * root; unreadable entries degrade to a placeholder instead of failing the
 * whole turn.
 */
export function loadContextFiles(
  projectRoot: string,
  relPaths: string[],
  files: FileService,
): ContextFile[] {
  const root = toReal(projectRoot)
  const grant: WorkspaceGrant = {
    root,
    mode: 'read',
    source: 'project',
    grantedAt: Date.now(),
  }

  const result: ContextFile[] = []
  const seen = new Set<string>()
  for (const relPath of relPaths) {
    const path = relPath.replace(/^\.\//, '').trim()
    if (!path || seen.has(path)) continue
    seen.add(path)
    result.push(loadRelative(root, grant, path, path, files))
  }
  return result
}
