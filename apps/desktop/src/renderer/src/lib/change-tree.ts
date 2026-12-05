/**
 * 改动文件按父文件夹聚合成目录树（diff 文件树）。
 * 只包含有改动的路径；无分支的连续目录链压缩成一行，减少纵向层级。
 */
import type { ChangedFile } from '@nioma/protocol'

export interface ChangeDirNode {
  kind: 'dir'
  /** 展示名；连续单分支目录会合并为带斜杠的路径。 */
  name: string
  /** 相对项目根的目录路径，用作折叠状态 key。 */
  path: string
  children: ChangeTreeNode[]
}

export interface ChangeFileNode {
  kind: 'file'
  name: string
  /** 相对项目根的文件路径。 */
  relPath: string
  file: ChangedFile
}

export type ChangeTreeNode = ChangeDirNode | ChangeFileNode

export interface ChangeStats {
  files: number
  added: number
  removed: number
}

interface DraftDir {
  name: string
  path: string
  dirs: Map<string, DraftDir>
  files: Map<string, ChangeFileNode>
}

function draft(name: string, path: string): DraftDir {
  return { name, path, dirs: new Map(), files: new Map() }
}

function toRelative(path: string, rootPath?: string): string {
  const normalized = path.replaceAll('\\', '/')
  if (rootPath) {
    const root = rootPath.replaceAll('\\', '/').replace(/\/+$/, '')
    if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1)
  }
  return normalized.replace(/^\/+/, '')
}

function compareNodes(left: ChangeTreeNode, right: ChangeTreeNode): number {
  if (left.kind !== right.kind) return left.kind === 'dir' ? -1 : 1
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
}

function finalizeChildren(dir: DraftDir): ChangeTreeNode[] {
  const nodes: ChangeTreeNode[] = [
    ...[...dir.dirs.values()].map(finalizeDir),
    ...dir.files.values(),
  ]
  return nodes.sort(compareNodes)
}

function finalizeDir(dir: DraftDir): ChangeDirNode {
  let node: ChangeDirNode = { kind: 'dir', name: dir.name, path: dir.path, children: finalizeChildren(dir) }
  // 只压缩纯目录链；同层还有文件或别的目录时保留真实层级。
  while (node.children.length === 1) {
    const only = node.children[0]
    if (!only || only.kind !== 'dir') break
    node = { kind: 'dir', name: `${node.name}/${only.name}`, path: only.path, children: only.children }
  }
  return node
}

/** 生成“目录优先、文件随后”的改动树；rootPath 用于把绝对路径相对化。 */
export function buildChangeTree(
  changes: readonly ChangedFile[],
  rootPath?: string,
): ChangeTreeNode[] {
  const root = draft('', '')

  for (const file of changes) {
    const relPath = toRelative(file.path, rootPath)
    const segments = relPath.split('/').filter(Boolean)
    const name = segments.pop()
    if (!name) continue

    let parent = root
    let current = ''
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment
      let dir = parent.dirs.get(segment)
      if (!dir) {
        dir = draft(segment, current)
        parent.dirs.set(segment, dir)
      }
      parent = dir
    }
    parent.files.set(name, { kind: 'file', name, relPath, file })
  }

  return finalizeChildren(root)
}

/** 汇总一棵子树的文件数与增删行数。 */
export function changeStats(nodes: readonly ChangeTreeNode[]): ChangeStats {
  const total: ChangeStats = { files: 0, added: 0, removed: 0 }
  for (const node of nodes) {
    if (node.kind === 'file') {
      total.files += 1
      total.added += node.file.added
      total.removed += node.file.removed
    } else {
      const sub = changeStats(node.children)
      total.files += sub.files
      total.added += sub.added
      total.removed += sub.removed
    }
  }
  return total
}