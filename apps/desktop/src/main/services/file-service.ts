import { createHash } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { mediaKindFromPath } from '@nioma/protocol'
import type { FileNode, FilePreview } from '@nioma/protocol'
import { assertInsideGrant, toReal } from './workspace'

/** 目录树与目录监听共用同一份忽略表：两边口径不一致会让“变了但树没变”重现。 */
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'release',
  'coverage',
  '.next',
  '.cache',
  '.turbo',
  // Windows 系统目录：盘符根下必然出现，普通用户读不到，列进树里只会多一个空节点。
  '$Recycle.Bin',
  'System Volume Information',
  '$WinREAgent',
])

const MAX_ENTRIES = 2000
const MAX_DEPTH = 6
const MAX_PREVIEW_BYTES = 1_000_000
const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_IMPORT_FILES = 20
const MAX_IMPORT_BYTES = 20 * 1024 * 1024
const MAX_IMPORT_DIRS = 5
const MAX_FOLDER_FILES = 200
const MAX_FOLDER_BYTES = 200 * 1024 * 1024

/** 流式计算文件 SHA-256，避免大文件整份读入内存。 */
function hashFileSync(path: string): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read <= 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

export interface FileStat {
  path: string
  size: number
  mtimeMs: number
  sha256: string
}

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

/**
 * 读目录内容；读不到（Windows 系统目录、权限不足的目录、已被移除的外置盘）返回 null。
 *
 * 目录树是整棵一次性拉下来的：一个子目录 EPERM 不能让整棵树失败。
 * 把 `C:\$Recycle.Bin\S-1-5-18` 这类目录如实显示成空目录，比“目录加载失败”有用。
 */
export function readDirEntries(dir: string): Dirent[] | null {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
}

/** 项目内相对路径的入口校验：拒绝绝对路径、盘符与空字节。 */
function relativeRequest(relPath: string): string {
  const requested = relPath.trim().replaceAll('\\', '/')
  if (!requested || isAbsolute(requested) || /^[a-zA-Z]:\//.test(requested) || requested.includes('\0')) {
    throw new Error('请输入项目内的相对文件路径')
  }
  return requested
}

function isBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8000)
  return sample.includes(0)
}

/** 只读文件头部至多 maxBytes 字节，不把超大文件整份读入内存。 */
function readPrefixSync(path: string, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0)
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(maxBytes)
    let offset = 0
    while (offset < maxBytes) {
      const count = readSync(fd, buffer, offset, maxBytes - offset, null)
      if (count <= 0) break
      offset += count
    }
    return offset === maxBytes ? buffer : buffer.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}

/** 字节截断可能落在 UTF-8 多字节字符中间：丢弃尾部不完整序列，避免解码出 U+FFFD。 */
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer
  let lead = buffer.length - 1
  let continuation = 0
  while (lead >= 0 && continuation < 3 && (buffer[lead]! & 0xc0) === 0x80) {
    lead -= 1
    continuation += 1
  }
  if (lead < 0) return buffer
  const byte = buffer[lead]!
  const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
  return buffer.length - lead < expected ? buffer.subarray(0, lead) : buffer
}

export class FileService {
  list(projectRoot: string): FileNode[] {
    const root = toReal(projectRoot)
    const rootEntries = readDirEntries(root)
    // 根目录本身读不到才是真失败（盘符被拔、权限不足）：空树会被渲染层当成“项目为空”。
    if (rootEntries === null) throw new Error(`无法读取项目目录，请检查访问权限：${root}`)
    let count = 0

    const walk = (dir: string, entries: Dirent[], depth: number): FileNode[] => {
      const nodes: FileNode[] = []

      for (const entry of entries) {
        if (count >= MAX_ENTRIES) break
        if (entry.name === '.DS_Store') continue
        // 符号链接与 Windows 目录联接（junction）指向项目外或绕回上层，不跟进。
        if (entry.isSymbolicLink()) continue

        const absolute = join(dir, entry.name)
        const rel = toPosix(relative(root, absolute))

        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue
          count += 1
          nodes.push({
            name: entry.name,
            path: rel,
            type: 'dir',
            children:
              depth + 1 > MAX_DEPTH || count >= MAX_ENTRIES
                ? []
                : walk(absolute, readDirEntries(absolute) ?? [], depth + 1),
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

    return walk(root, rootEntries, 0)
  }

  create(projectRoot: string, relPath: string): FilePreview {
    const requested = relativeRequest(relPath)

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

  /** 读取文件元信息与内容哈希，供多客户端乐观并发控制使用。 */
  stat(projectRoot: string, relPath: string): FileStat {
    const requested = relativeRequest(relPath)
    const root = toReal(projectRoot)
    const absolute = join(root, requested)
    const grant = { root, mode: 'read' as const, source: 'project' as const, grantedAt: Date.now() }
    assertInsideGrant(absolute, [grant])
    if (!existsSync(absolute)) throw new Error('文件不存在，可能已被删除或撤销')
    const info = lstatSync(absolute)
    if (!info.isFile()) throw new Error('不是文件')
    return {
      path: toPosix(relative(root, absolute)),
      size: info.size,
      mtimeMs: info.mtimeMs,
      sha256: hashFileSync(absolute),
    }
  }

  /** 覆盖已有文本文件内容：先写同目录临时文件再原子替换，避免中断留下半截内容。 */
  write(
    projectRoot: string,
    relPath: string,
    content: string,
    options: { expectedSha256?: string } = {},
  ): FilePreview {
    if (typeof content !== 'string') throw new Error('文件内容必须是字符串')
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
      throw new Error('文件内容过大，最多 2 MiB')
    }
    const requested = relativeRequest(relPath)

    const root = toReal(projectRoot)
    const absolute = join(root, requested)
    const grant = { root, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }
    assertInsideGrant(absolute, [grant])
    if (!existsSync(absolute)) throw new Error('文件不存在，请先创建')
    if (!lstatSync(absolute).isFile()) throw new Error('只能写入文件，不能写入目录')

    if (options.expectedSha256 !== undefined) {
      if (!/^[0-9a-f]{64}$/i.test(options.expectedSha256)) throw new Error('参数 expectedSha256 无效')
      if (hashFileSync(absolute) !== options.expectedSha256.toLowerCase()) {
        throw new Error('FILE_WRITE_CONFLICT: 文件已被其他客户端修改，请重新读取后再写入')
      }
    }

    const partial = `${absolute}.nioma-write-${process.pid}-${Date.now()}`
    try {
      writeFileSync(partial, content, { encoding: 'utf8', flag: 'wx' })
      renameSync(partial, absolute)
    } catch (error) {
      try { unlinkSync(partial) } catch { /* 清理失败不掩盖原始错误 */ }
      throw error
    }
    return this.read(root, toPosix(relative(root, absolute)))
  }

  delete(projectRoot: string, relPath: string): void {
    const requested = relativeRequest(relPath)

    const root = toReal(projectRoot)
    const absolute = join(root, requested)
    const grant = { root, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }
    assertInsideGrant(absolute, [grant])
    if (!existsSync(absolute)) throw new Error('文件不存在')
    if (!lstatSync(absolute).isFile()) throw new Error('只能删除文件，不能删除目录')

    unlinkSync(absolute)
  }

  /**
   * 改相对路径：末段变了就是重命名，目录变了就是移动。两者是同一个动作，
   * 所以菜单里合成一个「重命名 / 移动」入口。返回新的相对路径。
   */
  move(projectRoot: string, fromRel: string, toRel: string): string {
    const from = relativeRequest(fromRel)
    const to = relativeRequest(toRel)
    if (from === to) return to
    if (to.split('/').includes('..')) throw new Error('目标路径不能包含 ..')

    const root = toReal(projectRoot)
    const grant = { root, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }
    const fromAbs = join(root, from)
    const toAbs = join(root, to)
    assertInsideGrant(fromAbs, [grant])
    assertInsideGrant(toAbs, [grant])

    if (!existsSync(fromAbs)) throw new Error('文件不存在，可能已被删除或撤销')
    if (!lstatSync(fromAbs).isFile()) throw new Error('只能移动或重命名文件，不能对目录操作')

    // 大小写不敏感的文件系统上，只改大小写也会命中 existsSync：同一文件允许。
    if (existsSync(toAbs) && toReal(fromAbs) !== toReal(toAbs)) {
      throw new Error('目标位置已有同名文件')
    }

    const parent = dirname(toAbs)
    if (!existsSync(parent) || !lstatSync(parent).isDirectory()) {
      throw new Error('目标文件夹不存在')
    }

    renameSync(fromAbs, toAbs)
    return toPosix(relative(root, toAbs))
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
        const entries = readDirEntries(dir)
        // 选中的文件夹读不了（系统目录、权限不足）：说清楚是哪一层，
        // 不要把 EPERM 原文报给渲染层。
        if (entries === null) throw new Error(`无法读取文件夹，请检查访问权限：${rel || name}`)

        for (const entry of entries) {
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

    // A listed file can disappear before it is opened: the agent may delete it,
    // or a revert may drop it. Report that plainly instead of a raw ENOENT.
    if (!existsSync(absolute)) throw new Error('文件不存在，可能已被删除或撤销')

    const stat = lstatSync(absolute)
    if (!stat.isFile()) throw new Error('不是文件')

    // 图片/视频/音频一律走媒体协议：内容不内联，交给 <img>/<video>/<audio> 流式读取。
    const media = mediaKindFromPath(relPath)
    if (media) {
      return { path: relPath, content: '', truncated: false, binary: true, media }
    }

    const truncated = stat.size > MAX_PREVIEW_BYTES
    // 只读取预览上限字节；大文件不再先整份 readFileSync 再截断。
    const buffer = readPrefixSync(absolute, Math.min(stat.size, MAX_PREVIEW_BYTES))

    if (isBinary(buffer)) {
      return { path: relPath, content: '', truncated, binary: true }
    }

    const textBuffer = truncated ? trimIncompleteUtf8Tail(buffer) : buffer
    return {
      path: relPath,
      content: textBuffer.toString('utf8'),
      truncated,
      binary: false,
    }
  }
}
