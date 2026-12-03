import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { FileNode, FilePreview } from '@nioma/protocol'
import { assertInsideGrant, toReal } from './workspace'

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'release',
  'coverage',
  '.next',
  '.cache',
  '.turbo',
])

const MAX_ENTRIES = 2000
const MAX_DEPTH = 6
const MAX_PREVIEW_BYTES = 1_000_000

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

function isBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8000)
  return sample.includes(0)
}

export class FileService {
  list(projectRoot: string): FileNode[] {
    const root = toReal(projectRoot)
    let count = 0

    const walk = (dir: string, depth: number): FileNode[] => {
      if (depth > MAX_DEPTH || count >= MAX_ENTRIES) return []

      const entries = readdirSync(dir, { withFileTypes: true })
      const nodes: FileNode[] = []

      for (const entry of entries) {
        if (count >= MAX_ENTRIES) break
        if (entry.name === '.DS_Store') continue

        const absolute = join(dir, entry.name)
        const rel = toPosix(relative(root, absolute))

        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue
          count += 1
          nodes.push({
            name: entry.name,
            path: rel,
            type: 'dir',
            children: walk(absolute, depth + 1),
          })
        } else if (entry.isFile()) {
          count += 1
          nodes.push({ name: entry.name, path: rel, type: 'file' })
        }
      }

      return nodes.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
        return a.name.localeCompare(b.name)
      })
    }

    return walk(root, 0)
  }

  read(projectRoot: string, relPath: string): FilePreview {
    const root = toReal(projectRoot)
    const absolute = join(root, relPath)
    const grant = { root, mode: 'read' as const, source: 'project' as const, grantedAt: Date.now() }
    assertInsideGrant(absolute, [grant])

    const stat = lstatSync(absolute)
    if (!stat.isFile()) throw new Error('不是文件')

    const truncated = stat.size > MAX_PREVIEW_BYTES
    const buffer = readFileSync(absolute)
    const sliced = truncated ? buffer.subarray(0, MAX_PREVIEW_BYTES) : buffer

    if (isBinary(sliced)) {
      return { path: relPath, content: '', truncated, binary: true }
    }

    return {
      path: relPath,
      content: sliced.toString('utf8'),
      truncated,
      binary: false,
    }
  }
}
