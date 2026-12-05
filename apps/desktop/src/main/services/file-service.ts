import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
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
const MAX_IMPORT_FILES = 20
const MAX_IMPORT_BYTES = 20 * 1024 * 1024
const MAX_IMPORT_DIRS = 5
const MAX_FOLDER_FILES = 200
const MAX_FOLDER_BYTES = 200 * 1024 * 1024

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

  create(projectRoot: string, relPath: string): FilePreview {
    const requested = relPath.trim().replaceAll('\\', '/')
    if (!requested || isAbsolute(requested) || /^[a-zA-Z]:\//.test(requested) || requested.includes('\0')) {
      throw new Error('请输入项目内的相对文件路径')
    }

    const root = toReal(projectRoot)
    const absolute = join(root, requested)
    const grant = { root, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }
    assertInsideGrant(absolute, [grant])
    if (existsSync(absolute)) throw new Error('文件已存在，请换一个路径')

    mkdirSync(dirname(absolute), { recursive: true })
    assertInsideGrant(absolute, [grant])
    writeFileSync(absolute, '', { encoding: 'utf8', flag: 'wx' })
    return this.read(root, toPosix(relative(root, absolute)))
  }

  delete(projectRoot: string, relPath: string): void {
    const requested = relPath.trim().replaceAll('\\', '/')
    if (!requested || isAbsolute(requested) || /^[a-zA-Z]:\//.test(requested) || requested.includes('\0')) {
      throw new Error('请输入项目内的相对文件路径')
    }

    const root = toReal(projectRoot)
    const absolute = join(root, requested)
    const grant = { root, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }
    assertInsideGrant(absolute, [grant])
    if (!existsSync(absolute)) throw new Error('文件不存在')
    if (!lstatSync(absolute).isFile()) throw new Error('只能删除文件，不能删除目录')

    unlinkSync(absolute)
  }

  importPaths(projectRoot: string, sourcePaths: string[]): string[] {
    if (sourcePaths.length === 0) return []
    if (sourcePaths.length > MAX_IMPORT_FILES) throw new Error(`一次最多导入 ${MAX_IMPORT_FILES} 个文件`)

    const root = toReal(projectRoot)
    const grant = { root, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }
    const reserved = new Set<string>()
    const plans = sourcePaths.map((source) => {
      const stat = statSync(source)
      if (!stat.isFile()) throw new Error('只能选择普通文件')
      if (stat.size > MAX_IMPORT_BYTES) throw new Error('单个导入文件不能超过 20MB')

      const name = basename(source)
      const extension = extname(name)
      const stem = basename(name, extension)
      let targetName = name
      let sequence = 1
      while (existsSync(join(root, targetName)) || reserved.has(targetName)) {
        targetName = `${stem}-${sequence++}${extension}`
      }
      reserved.add(targetName)
      const target = join(root, targetName)
      assertInsideGrant(target, [grant])
      return { source, target, relPath: targetName }
    })

    for (const plan of plans) copyFileSync(plan.source, plan.target, constants.COPYFILE_EXCL)
    return plans.map((plan) => plan.relPath)
  }

  importFolders(projectRoot: string, sourcePaths: string[]): string[] {
    if (sourcePaths.length === 0) return []
    if (sourcePaths.length > MAX_IMPORT_DIRS) throw new Error(`一次最多导入 ${MAX_IMPORT_DIRS} 个文件夹`)

    const root = toReal(projectRoot)
    const grant = { root, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }
    const reserved = new Set<string>()
    const copies: Array<{ source: string; target: string }> = []
    const directories = new Set<string>()
    const topNames: string[] = []
    let fileCount = 0
    let totalBytes = 0

    for (const source of sourcePaths) {
      const stat = statSync(source)
      if (!stat.isDirectory()) throw new Error('只能选择文件夹')

      const name = basename(source)
      let targetName = name
      let sequence = 1
      while (existsSync(join(root, targetName)) || reserved.has(targetName)) {
        targetName = `${name}-${sequence++}`
      }
      reserved.add(targetName)
      const targetRoot = join(root, targetName)
      assertInsideGrant(targetRoot, [grant])
      directories.add(targetRoot)
      topNames.push(targetName)

      // Snapshot the source tree before any copy so an in-project source
      // cannot feed itself. Symlinks are skipped to avoid cycles/escapes.
      const walk = (dir: string, rel: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === '.DS_Store' || entry.isSymbolicLink()) continue
          const absolute = join(dir, entry.name)
          const childRel = rel ? `${rel}/${entry.name}` : entry.name

          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue
            directories.add(join(targetRoot, childRel))
            walk(absolute, childRel)
          } else if (entry.isFile()) {
            const size = statSync(absolute).size
            if (size > MAX_IMPORT_BYTES) {
              throw new Error(`单个导入文件不能超过 20MB：${childRel}`)
            }
            fileCount += 1
            if (fileCount > MAX_FOLDER_FILES) {
              throw new Error(`一次导入的文件不能超过 ${MAX_FOLDER_FILES} 个`)
            }
            totalBytes += size
            if (totalBytes > MAX_FOLDER_BYTES) throw new Error('一次导入的总大小不能超过 200MB')
            copies.push({ source: absolute, target: join(targetRoot, childRel) })
          }
        }
      }
      walk(source, '')
    }

    if (copies.length === 0) {
      throw new Error('没有可导入的文件（node_modules、.git 等忽略目录与符号链接会被跳过）')
    }

    for (const dir of directories) mkdirSync(dir, { recursive: true })
    for (const copy of copies) {
      assertInsideGrant(copy.target, [grant])
      copyFileSync(copy.source, copy.target, constants.COPYFILE_EXCL)
    }
    return topNames
  }

  /** Drag-and-drop entry: accepts a mix of files and folders. */
  importDropped(projectRoot: string, sourcePaths: string[]): string[] {
    if (sourcePaths.length === 0) return []
    if (sourcePaths.length > MAX_IMPORT_FILES + MAX_IMPORT_DIRS) {
      throw new Error(`一次最多拖入 ${MAX_IMPORT_FILES} 个文件或 ${MAX_IMPORT_DIRS} 个文件夹`)
    }

    const filePaths: string[] = []
    const dirPaths: string[] = []
    for (const source of sourcePaths) {
      const stat = statSync(source)
      if (stat.isDirectory()) {
        dirPaths.push(source)
      } else if (stat.isFile()) {
        if (stat.size > MAX_IMPORT_BYTES) throw new Error('单个导入文件不能超过 20MB')
        filePaths.push(source)
      } else {
        throw new Error('只能导入普通文件或文件夹')
      }
    }
    if (filePaths.length > MAX_IMPORT_FILES) throw new Error(`一次最多导入 ${MAX_IMPORT_FILES} 个文件`)
    if (dirPaths.length > MAX_IMPORT_DIRS) throw new Error(`一次最多导入 ${MAX_IMPORT_DIRS} 个文件夹`)

    // Folders first so file collision numbering sees the new directories.
    const dirNames = dirPaths.length > 0 ? this.importFolders(projectRoot, dirPaths) : []
    const fileNames = filePaths.length > 0 ? this.importPaths(projectRoot, filePaths) : []
    return [...dirNames, ...fileNames]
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
