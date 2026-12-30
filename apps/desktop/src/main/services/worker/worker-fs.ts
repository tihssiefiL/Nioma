import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { getConfigDir } from '../../config-paths'

/** 文件读取单次最大字节数（防止一次性读入超大文件）。 */
export const WORKER_FILE_READ_LIMIT = 256 * 1024
/** 搜索文件时最多扫描的文件数量。 */
const SEARCH_FILE_SCAN_LIMIT = 4000

export class WorkerFsError extends Error {
  constructor(
    readonly code:
      | 'WORKER_INVALID_INPUT'
      | 'WORKER_FORBIDDEN'
      | 'WORKER_CONFLICT'
      | 'WORKER_NOT_FOUND',
    message: string,
  ) {
    super(`${code}: ${message}`)
  }
}

function inside(base: string, candidate: string): boolean {
  return candidate === base || candidate.startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * 项目根内的路径解析与符号链接防逃逸。
 *
 * - 拒绝绝对路径与 `..` 穿越；
 * - 对已存在路径与最近存在祖先做 realpath，确保真实路径仍在根内；
 * - 不跟随指向根外的符号链接。
 */
export function resolveProjectPath(root: string, relativePath: string, options: { allowRoot?: boolean } = {}): string {
  if (typeof relativePath !== 'string') throw new WorkerFsError('WORKER_INVALID_INPUT', '路径必须是字符串')
  const trimmed = relativePath.trim()
  if (trimmed.includes('\0')) throw new WorkerFsError('WORKER_INVALID_INPUT', '路径包含非法字符')
  if (isAbsolute(trimmed)) throw new WorkerFsError('WORKER_FORBIDDEN', '只允许项目内相对路径')
  const realRoot = realpathSync(root)
  const normalized = trimmed === '' || trimmed === '.' ? realRoot : resolve(realRoot, trimmed)
  if (!inside(realRoot, normalized)) throw new WorkerFsError('WORKER_FORBIDDEN', '路径越出项目目录')
  if (normalized === realRoot && options.allowRoot === false) {
    throw new WorkerFsError('WORKER_INVALID_INPUT', '需要具体文件或目录路径')
  }
  // 沿最近存在的祖先检查真实路径，防止符号链接逃逸。
  let probe = normalized
  for (;;) {
    if (existsSync(probe) || lstatExists(probe)) {
      let real: string
      try {
        real = realpathSync(probe)
      } catch {
        // 悬空符号链接：取父目录真实路径再拼接文件名。
        const parent = dirname(probe)
        if (!existsSync(parent)) throw new WorkerFsError('WORKER_FORBIDDEN', '无法解析路径')
        real = join(realpathSync(parent), basename(probe))
      }
      if (!inside(realRoot, real)) throw new WorkerFsError('WORKER_FORBIDDEN', '符号链接指向项目目录之外')
      break
    }
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  return normalized
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/** 简单行级 diff（LCS 上限内的完整 diff，超出时退化为首尾摘要）。 */
export function simpleDiff(before: string, after: string, maxLines = 400): string {
  if (before === after) return ''
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length > maxLines || b.length > maxLines) {
    return `--- 修改前 ${a.length} 行 / 修改后 ${b.length} 行（内容较大，省略逐行 diff）`
  }
  const n = a.length
  const m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const lines: string[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push(` ${a[i]!}`)
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push(`-${a[i]!}`)
      i += 1
    } else {
      lines.push(`+${b[j]!}`)
      j += 1
    }
  }
  while (i < n) {
    lines.push(`-${a[i]!}`)
    i += 1
  }
  while (j < m) {
    lines.push(`+${b[j]!}`)
    j += 1
  }
  return lines.join('\n')
}

function countChanges(before: string, after: string): { added: number; removed: number } {
  const beforeLines = before.split('\n').length
  const afterLines = after.split('\n').length
  const diff = simpleDiff(before, after)
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  // 大文件退化摘要时用行数估算。
  if (added === 0 && removed === 0 && before !== after) {
    added = Math.max(0, afterLines - beforeLines)
    removed = Math.max(0, beforeLines - afterLines)
  }
  return { added, removed }
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const len = Math.min(buffer.length, 4096)
  for (let i = 0; i < len; i += 1) if (buffer[i] === 0) return true
  return false
}

export interface WorkerFileBackup {
  id: string
  path: string
  existed: boolean
  content?: string
  at: number
}

/** 项目内受控文件操作与回滚备份（内存保留最近 100 条）。 */
export class WorkerFileTools {
  private readonly backups: WorkerFileBackup[] = []
  private backupSeq = 0

  constructor(
    private readonly resolveRoot: (projectId: string) => string,
    private readonly now: () => number = Date.now,
    private readonly backupDir: string = join(getConfigDir(), 'worker-backups'),
  ) {}

  private root(projectId: string): string {
    const root = this.resolveRoot(projectId)
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new WorkerFsError('WORKER_NOT_FOUND', '项目目录不存在')
    }
    // 统一用真实路径：macOS /tmp → /private/tmp 等符号链接下 relative() 才能成立。
    return realpathSync(root)
  }

  private backup(root: string, absPath: string): WorkerFileBackup {
    const existed = existsSync(absPath) && statSync(absPath).isFile()
    const record: WorkerFileBackup = {
      id: `wb-${++this.backupSeq}`,
      path: relative(root, absPath) || '.',
      existed,
      ...(existed ? { content: readFileSync(absPath, 'utf8') } : {}),
      at: this.now(),
    }
    this.backups.push(record)
    if (this.backups.length > 100) this.backups.shift()
    try {
      mkdirSync(this.backupDir, { recursive: true })
      writeFileSync(join(this.backupDir, `${record.id}.json`), JSON.stringify(record), 'utf8')
    } catch {
      // 备份落盘失败不阻断主操作；内存里仍保留最近备份。
    }
    return record
  }

  /** 回滚到指定备份：恢复原内容（新建文件则删除），返回变更摘要。 */
  rollback(projectId: string, backupId: string): Record<string, unknown> {
    if (!/^wb-\d+$/.test(backupId)) {
      throw new WorkerFsError('WORKER_INVALID_INPUT', 'backupId 格式无效')
    }
    const root = this.root(projectId)
    let record = this.backups.find((item) => item.id === backupId)
    if (!record) {
      try {
        record = JSON.parse(readFileSync(join(this.backupDir, `${backupId}.json`), 'utf8')) as WorkerFileBackup
      } catch {
        throw new WorkerFsError('WORKER_NOT_FOUND', '备份不存在')
      }
    }
    if (!record || typeof record.path !== 'string') {
      throw new WorkerFsError('WORKER_NOT_FOUND', '备份不存在')
    }
    const abs = resolveProjectPath(root, record.path, { allowRoot: false })
    if (record.existed && typeof record.content === 'string') {
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, record.content, 'utf8')
    } else if (existsSync(abs)) {
      rmSync(abs, { force: true })
    }
    return { backupId, path: record.path, restored: true, createdAt: record.at }
  }

  listFiles(projectId: string, input: { path?: string; depth?: number; limit?: number } = {}): {
    path: string
    entries: Array<{ path: string; name: string; type: 'file' | 'dir' | 'symlink'; size?: number }>
    truncated: boolean
  } {
    const root = this.root(projectId)
    const target = resolveProjectPath(root, input.path ?? '.')
    if (!existsSync(target) || !statSync(target).isDirectory()) {
      throw new WorkerFsError('WORKER_NOT_FOUND', '目录不存在')
    }
    const depth = Math.min(Math.max(Math.floor(input.depth ?? 2), 0), 5)
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 1000)
    const entries: Array<{ path: string; name: string; type: 'file' | 'dir' | 'symlink'; size?: number }> = []
    let truncated = false
    const walk = (dir: string, level: number): void => {
      if (truncated) return
      for (const name of readdirSync(dir).sort()) {
        if (name === '.git' || name === 'node_modules') continue
        const abs = join(dir, name)
        const rel = relative(root, abs).split(sep).join('/')
        let stat
        try {
          stat = lstatSync(abs)
        } catch {
          continue
        }
        if (entries.length >= limit) {
          truncated = true
          return
        }
        if (stat.isSymbolicLink()) {
          entries.push({ path: rel, name, type: 'symlink' })
        } else if (stat.isDirectory()) {
          entries.push({ path: rel, name, type: 'dir' })
          if (level < depth) walk(abs, level + 1)
        } else {
          entries.push({ path: rel, name, type: 'file', size: stat.size })
        }
      }
    }
    walk(target, 0)
    return {
      path: relative(root, target).split(sep).join('/') || '.',
      entries,
      truncated,
    }
  }

  readFile(
    projectId: string,
    input: { path: string; offset?: number; limit?: number; maxBytes?: number },
  ): {
    path: string
    content: string
    offset: number
    totalLines: number
    truncated: boolean
    nextOffset?: number
    sha256: string
    size: number
  } {
    const root = this.root(projectId)
    const abs = resolveProjectPath(root, input.path, { allowRoot: false })
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new WorkerFsError('WORKER_NOT_FOUND', '文件不存在')
    }
    const buffer = readFileSync(abs)
    if (isBinaryBuffer(buffer)) throw new WorkerFsError('WORKER_INVALID_INPUT', '二进制文件不支持文本读取')
    const maxBytes = Math.min(Math.max(input.maxBytes ?? WORKER_FILE_READ_LIMIT, 1), WORKER_FILE_READ_LIMIT)
    const text = buffer.subarray(0, maxBytes).toString('utf8')
    const lines = text.split('\n')
    const totalLines = buffer.toString('utf8').split('\n').length
    const offset = Math.max(Math.floor(input.offset ?? 0), 0)
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 2000)
    const slice = lines.slice(offset, offset + limit)
    const consumed = slice.length
    const truncated = offset + consumed < totalLines || buffer.length > maxBytes
    return {
      path: relative(root, abs).split(sep).join('/'),
      content: slice.join('\n'),
      offset,
      totalLines,
      truncated,
      ...(truncated ? { nextOffset: offset + consumed } : {}),
      sha256: sha256(buffer),
      size: buffer.length,
    }
  }

  searchFiles(
    projectId: string,
    input: { query: string; path?: string; maxResults?: number; ignoreCase?: boolean },
  ): { matches: Array<{ path: string; line: number; text: string }>; scanned: number; truncated: boolean } {
    const root = this.root(projectId)
    const query = input.query
    if (!query) throw new WorkerFsError('WORKER_INVALID_INPUT', 'query 不能为空')
    const start = resolveProjectPath(root, input.path ?? '.')
    const maxResults = Math.min(Math.max(Math.floor(input.maxResults ?? 50), 1), 200)
    const needle = input.ignoreCase ? query.toLowerCase() : query
    const matches: Array<{ path: string; line: number; text: string }> = []
    let scanned = 0
    let truncated = false
    const visit = (abs: string): void => {
      if (truncated) return
      let stat
      try {
        stat = lstatSync(abs)
      } catch {
        return
      }
      if (stat.isSymbolicLink()) return
      if (stat.isDirectory()) {
        for (const name of readdirSync(abs)) {
          if (name === '.git' || name === 'node_modules' || name === 'dist' || name === 'build') continue
          visit(join(abs, name))
          if (truncated) return
        }
        return
      }
      if (!stat.isFile() || stat.size > 1024 * 1024) return
      if (scanned >= SEARCH_FILE_SCAN_LIMIT) {
        truncated = true
        return
      }
      scanned += 1
      const buffer = readFileSync(abs)
      if (isBinaryBuffer(buffer)) return
      const lines = buffer.toString('utf8').split('\n')
      const rel = relative(root, abs).split(sep).join('/')
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? ''
        const haystack = input.ignoreCase ? line.toLowerCase() : line
        if (!haystack.includes(needle)) continue
        if (matches.length >= maxResults) {
          truncated = true
          return
        }
        matches.push({ path: rel, line: i + 1, text: line.slice(0, 500) })
      }
    }
    visit(start)
    return { matches, scanned, truncated }
  }

  fileInfo(projectId: string, path: string): Record<string, unknown> {
    const root = this.root(projectId)
    const abs = resolveProjectPath(root, path, { allowRoot: true })
    if (!existsSync(abs)) throw new WorkerFsError('WORKER_NOT_FOUND', '路径不存在')
    const stat = lstatSync(abs)
    const info: Record<string, unknown> = {
      path: relative(root, abs).split(sep).join('/') || '.',
      type: stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'dir' : 'file',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    }
    if (stat.isFile()) {
      const buffer = readFileSync(abs)
      info.sha256 = sha256(buffer)
      info.binary = isBinaryBuffer(buffer)
      if (!info.binary) info.lines = buffer.toString('utf8').split('\n').length
    }
    return info
  }

  writeFile(
    projectId: string,
    input: { path: string; content: string; expectedSha256?: string; create?: boolean },
  ): Record<string, unknown> {
    const root = this.root(projectId)
    const abs = resolveProjectPath(root, input.path, { allowRoot: false })
    const hasExisting = existsSync(abs)
    if (hasExisting && statSync(abs).isDirectory()) {
      throw new WorkerFsError('WORKER_INVALID_INPUT', '目标是目录')
    }
    if (!hasExisting && input.create === false) {
      throw new WorkerFsError('WORKER_NOT_FOUND', '文件不存在')
    }
    const beforeBuffer = hasExisting ? readFileSync(abs) : Buffer.alloc(0)
    if (input.expectedSha256 && sha256(beforeBuffer) !== input.expectedSha256) {
      throw new WorkerFsError('WORKER_CONFLICT', '文件已被修改（版本校验失败），请先重新读取')
    }
    const backup = this.backup(root, abs)
    mkdirSync(dirname(abs), { recursive: true })
    const next = Buffer.from(input.content, 'utf8')
    writeFileSync(abs, next)
    const beforeText = isBinaryBuffer(beforeBuffer) ? '' : beforeBuffer.toString('utf8')
    const diff = simpleDiff(beforeText, input.content)
    return {
      path: relative(root, abs).split(sep).join('/'),
      created: !hasExisting,
      bytes: next.length,
      sha256: sha256(next),
      backupId: backup.id,
      ...countChanges(beforeText, input.content),
      diff: diff.slice(0, 8000),
      diffTruncated: diff.length > 8000,
    }
  }

  applyPatch(
    projectId: string,
    input: {
      path: string
      oldText?: string
      newText?: string
      edits?: Array<{ oldText: string; newText: string }>
      expectedSha256?: string
    },
  ): Record<string, unknown> {
    const root = this.root(projectId)
    const abs = resolveProjectPath(root, input.path, { allowRoot: false })
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new WorkerFsError('WORKER_NOT_FOUND', '文件不存在')
    }
    const beforeBuffer = readFileSync(abs)
    if (input.expectedSha256 && sha256(beforeBuffer) !== input.expectedSha256) {
      throw new WorkerFsError('WORKER_CONFLICT', '文件已被修改（版本校验失败），请先重新读取')
    }
    const before = beforeBuffer.toString('utf8')
    const edits = input.edits ?? (input.oldText !== undefined && input.newText !== undefined
      ? [{ oldText: input.oldText, newText: input.newText }]
      : [])
    if (edits.length === 0) throw new WorkerFsError('WORKER_INVALID_INPUT', '需要 oldText/newText 或 edits')
    let after = before
    for (const edit of edits) {
      if (!edit.oldText) throw new WorkerFsError('WORKER_INVALID_INPUT', 'oldText 不能为空')
      const first = after.indexOf(edit.oldText)
      if (first < 0) throw new WorkerFsError('WORKER_CONFLICT', '未找到要替换的文本')
      if (after.indexOf(edit.oldText, first + 1) >= 0) {
        throw new WorkerFsError('WORKER_CONFLICT', '匹配到多处文本，请提供更精确的上下文')
      }
      after = `${after.slice(0, first)}${edit.newText}${after.slice(first + edit.oldText.length)}`
    }
    const backup = this.backup(root, abs)
    writeFileSync(abs, after, 'utf8')
    const diff = simpleDiff(before, after)
    return {
      path: relative(root, abs).split(sep).join('/'),
      replacements: edits.length,
      sha256: sha256(after),
      backupId: backup.id,
      ...countChanges(before, after),
      diff: diff.slice(0, 8000),
      diffTruncated: diff.length > 8000,
    }
  }

  createDirectory(projectId: string, path: string): Record<string, unknown> {
    const root = this.root(projectId)
    const abs = resolveProjectPath(root, path, { allowRoot: false })
    mkdirSync(abs, { recursive: true })
    return { path: relative(root, abs).split(sep).join('/'), created: true }
  }

  moveFile(projectId: string, from: string, to: string): Record<string, unknown> {
    const root = this.root(projectId)
    const source = resolveProjectPath(root, from, { allowRoot: false })
    const target = resolveProjectPath(root, to, { allowRoot: false })
    if (!existsSync(source)) throw new WorkerFsError('WORKER_NOT_FOUND', '源路径不存在')
    if (existsSync(target)) throw new WorkerFsError('WORKER_CONFLICT', '目标路径已存在')
    mkdirSync(dirname(target), { recursive: true })
    renameSync(source, target)
    return {
      from: relative(root, source).split(sep).join('/'),
      to: relative(root, target).split(sep).join('/'),
      moved: true,
    }
  }

  deleteFile(projectId: string, path: string, recursive = false): Record<string, unknown> {
    const root = this.root(projectId)
    const abs = resolveProjectPath(root, path, { allowRoot: false })
    if (!existsSync(abs)) throw new WorkerFsError('WORKER_NOT_FOUND', '路径不存在')
    const stat = lstatSync(abs)
    const backup = stat.isFile() ? this.backup(root, abs) : undefined
    if (stat.isDirectory() && !recursive) {
      throw new WorkerFsError('WORKER_INVALID_INPUT', '删除目录需显式传 recursive=true')
    }
    rmSync(abs, { recursive: stat.isDirectory(), force: false })
    return {
      path: relative(root, abs).split(sep).join('/'),
      deleted: true,
      ...(backup ? { backupId: backup.id } : {}),
    }
  }
}
