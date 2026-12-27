import { accessSync, constants, existsSync, lstatSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { MAX_REFERENCES, describeError } from '@nioma/protocol'
import type {
  FilePreview,
  FsAccess,
  ReferenceKind,
  ReferencePathInfo,
  ReferenceTreeEntry,
  SessionReference,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import type { ProtectedFileStorage } from '../storage/protected-file-storage'
import { writeJsonFileAtomic } from '../storage/safe-file'
import { FileService, readDirEntries } from './file-service'
import { assertInsideGrant, isForbiddenRootPath, toReal } from './workspace'

interface StoreShape {
  version: 1
  items: SessionReference[]
}

function validateSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
    throw new Error('无效的会话 ID')
  }
}

function toPosix(path: string): string {
  return path.split('\\').join('/')
}

/**
 * 磁盘权限快照。探测失败按「无该权限」处理，不抛错：列表不应该因为某个路径
 * 没有权限而整体失败。
 *
 * `platform` 可注入，测试据此覆盖 Windows 分支。
 */
export function probeAccess(realPath: string, platform = process.platform): FsAccess {
  const can = (mode: number): boolean => {
    try {
      accessSync(realPath, mode)
      return true
    } catch {
      return false
    }
  }
  // Windows 的 X_OK 等价于 F_OK，测不出真实可执行性，直接标记为不适用。
  const executable = platform === 'win32' ? null : can(constants.X_OK)
  return { readable: can(constants.R_OK), writable: can(constants.W_OK), executable }
}

function isSessionReference(value: unknown): value is SessionReference {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<SessionReference>
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.path === 'string' &&
    item.path.length > 0 &&
    typeof item.name === 'string' &&
    item.name.length > 0 &&
    (item.kind === 'file' || item.kind === 'dir') &&
    typeof item.createdAt === 'number' &&
    Number.isFinite(item.createdAt)
  )
}

/**
 * 会话级外部路径引用。只存真实路径，不复制内容。
 *
 * 所有对外方法都以 `sessionId` 寻址，不跨会话共享状态；`available` 与
 * `permissions` 只是列表刷新时的快照，永不写回磁盘。
 */
export class ReferenceService {
  constructor(
    private readonly sessionsDir: string = join(getConfigDir(), 'sessions'),
    private readonly fileService: FileService = new FileService(),
    private readonly storage?: ProtectedFileStorage,
  ) {}

  /**
   * 拖拽与选择器共用的入口。路径来自渲染层时必须先经过这里：
   * `realpath` 归一化、类型校验、根目录拦截、去重与上限检查。
   */
  addPaths(sessionId: string, sourcePaths: unknown[]): SessionReference[] {
    validateSessionId(sessionId)
    if (!Array.isArray(sourcePaths)) throw new Error(describeError('REFERENCE_NO_LOCAL_PATH'))

    const existing = this.load(sessionId)
    const seen = new Set(existing.map((item) => item.path))
    const candidates: SessionReference[] = []

    for (const sourcePath of sourcePaths) {
      if (typeof sourcePath !== 'string' || !sourcePath) {
        throw new Error(describeError('REFERENCE_NO_LOCAL_PATH'))
      }

      const real = toReal(sourcePath)
      if (!existsSync(real)) throw new Error(describeError('REFERENCE_NOT_FOUND', sourcePath))

      const stat = lstatSync(real)
      const kind: ReferenceKind | null = stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null
      if (kind === null) throw new Error(describeError('REFERENCE_INVALID_TYPE', sourcePath))
      if (isForbiddenRootPath(real)) throw new Error(describeError('REFERENCE_ROOT_FORBIDDEN', real))
      if (seen.has(real)) continue

      seen.add(real)
      candidates.push({
        id: randomUUID(),
        path: real,
        name: basename(real) || real,
        kind,
        createdAt: Date.now(),
      })
    }

    if (existing.length + candidates.length > MAX_REFERENCES) {
      throw new Error(describeError('REFERENCE_LIMIT', `已有 ${existing.length} 条`))
    }

    if (candidates.length === 0) return this.list(sessionId)

    const next = [...existing, ...candidates]
    this.persist(sessionId, next)
    return this.list(sessionId)
  }

  list(sessionId: string): SessionReference[] {
    validateSessionId(sessionId)
    return this.load(sessionId).map((item) => {
      const available = this.probeAvailable(item)
      return available
        ? { ...item, available: true, permissions: probeAccess(item.path) }
        : { ...item, available: false }
    })
  }

  remove(sessionId: string, referenceId: string): SessionReference[] {
    validateSessionId(sessionId)
    const next = this.load(sessionId).filter((item) => item.id !== referenceId)
    this.persist(sessionId, next)
    return this.list(sessionId)
  }

  /**
   * 展开引用目录的一级。刻意不递归：外部目录可能是主目录或下载目录，
   * 深层遍历既慢又会把整棵树塞进渲染层。
   */
  tree(sessionId: string, referenceId: string, subPath = ''): ReferenceTreeEntry[] {
    const ref = this.require(sessionId, referenceId)
    if (ref.kind !== 'dir') throw new Error(describeError('REFERENCE_INVALID_TYPE', ref.path))

    const target = this.resolveInside(ref, subPath)
    if (!existsSync(target)) throw new Error(describeError('REFERENCE_NOT_FOUND', target))
    if (!lstatSync(target).isDirectory()) {
      throw new Error(describeError('REFERENCE_INVALID_TYPE', target))
    }

    const prefix = subPath ? `${subPath.replace(/\/+$/, '')}/` : ''
    const entries = readDirEntries(target)
    // 目录能 stat 却列不出来（Windows 系统目录、权限不足）：直接说清楚，
    // 不要把 EPERM 原文抛给渲染层。
    if (entries === null) throw new Error(`无法读取目录（权限不足或已被占用）：${target}`)

    return entries
      .filter((entry) => entry.name !== '.DS_Store')
      .map((entry): ReferenceTreeEntry | null => {
        const absolute = join(target, entry.name)
        const kind: ReferenceKind | null = entry.isDirectory()
          ? 'dir'
          : entry.isFile()
            ? 'file'
            : null
        if (kind === null) return null
        return {
          name: entry.name,
          path: `${prefix}${entry.name}`,
          type: kind,
          permissions: probeAccess(absolute),
        }
      })
      .filter((entry): entry is ReferenceTreeEntry => entry !== null)
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
        return a.name.localeCompare(b.name)
      })
  }

  preview(sessionId: string, referenceId: string, subPath = ''): FilePreview {
    const ref = this.require(sessionId, referenceId)
    const target = this.resolveInside(ref, subPath)
    if (!existsSync(target)) throw new Error(describeError('REFERENCE_NOT_FOUND', target))
    if (!lstatSync(target).isFile()) {
      throw new Error(describeError('REFERENCE_INVALID_TYPE', target))
    }
    // FileService 读的是相对根路径；根的授权由 resolveInside 保证。
    return this.fileService.read(ref.kind === 'dir' ? ref.path : dirname(ref.path), this.relPath(ref, subPath))
  }

  /**
   * 引用（或其目录内子路径）的绝对位置，供「在文件管理器中显示」使用。
   * 越界与不存在都由 `resolveInside` 的 `assertInsideGrant` 拦住。
   */
  absolutePath(sessionId: string, referenceId: string, subPath = ''): string {
    return this.resolveInside(this.require(sessionId, referenceId), subPath)
  }

  /**
   * 供 Agent 侧构造只读 grant。文件引用授权父目录——`WorkspaceGrant` 只有目录根，
   * 没有单文件白名单。
   */
  grantRoots(sessionId: string): Array<{ root: string; kind: ReferenceKind }> {
    validateSessionId(sessionId)
    return this.load(sessionId)
      .filter((item) => this.probeAvailable(item))
      .map((item) => ({
        root: item.kind === 'dir' ? item.path : dirname(item.path),
        kind: item.kind,
      }))
  }

  /** 提示词只声明存在且可读的引用。 */
  readablePaths(sessionId: string): ReferencePathInfo[] {
    validateSessionId(sessionId)
    return this.load(sessionId).flatMap((item) => {
      if (!this.probeAvailable(item)) return []
      if (!probeAccess(item.path).readable) return []
      return [{ path: item.path, kind: item.kind, name: item.name }]
    })
  }

  private require(sessionId: string, referenceId: string): SessionReference {
    validateSessionId(sessionId)
    const found = this.load(sessionId).find((item) => item.id === referenceId)
    if (!found) throw new Error(describeError('REFERENCE_NOT_FOUND', referenceId))
    return found
  }

  private probeAvailable(item: SessionReference): boolean {
    try {
      const stat = lstatSync(item.path)
      return item.kind === 'dir' ? stat.isDirectory() : stat.isFile()
    } catch {
      return false
    }
  }

  private relPath(ref: SessionReference, subPath: string): string {
    if (ref.kind === 'dir') return subPath
    return basename(ref.path)
  }

  /** 把相对子路径解析到引用根内，越界由 assertInsideGrant 拦截。 */
  private resolveInside(ref: SessionReference, subPath: string): string {
    const root = ref.kind === 'dir' ? ref.path : dirname(ref.path)
    const grant = {
      root,
      mode: 'read' as const,
      source: 'session-reference' as const,
      grantedAt: Date.now(),
    }
    const target = ref.kind === 'dir'
      ? subPath
        ? join(ref.path, toPosix(subPath))
        : ref.path
      : ref.path
    return assertInsideGrant(target, [grant]).absolute
  }

  private storePath(sessionId: string): string {
    return join(this.sessionsDir, sessionId, 'references.json')
  }

  private load(sessionId: string): SessionReference[] {
    if (this.storage) {
      // 加密模式：读取/校验失败显式抛出，绝不当作空引用列表覆盖磁盘数据。
      const parsed = this.storage.readJsonOrNull<unknown>(`${sessionId}.json`)
      if (parsed === null) return []
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('加密会话引用结构无效，拒绝按空列表覆盖')
      }
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) {
        throw new Error('加密会话引用列表无效，拒绝按空列表覆盖')
      }
      return items.filter(isSessionReference).map((item) => ({
        id: item.id,
        path: item.path,
        name: item.name,
        kind: item.kind,
        createdAt: item.createdAt,
      }))
    }
    const path = this.storePath(sessionId)
    if (!existsSync(path)) return []
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return []
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) return []
      // 只保留落盘字段：旧的 available / permissions 快照一律丢弃。
      return items.filter(isSessionReference).map((item) => ({
        id: item.id,
        path: item.path,
        name: item.name,
        kind: item.kind,
        createdAt: item.createdAt,
      }))
    } catch {
      return []
    }
  }

  private persist(sessionId: string, items: SessionReference[]): void {
    const payload: StoreShape = {
      version: 1,
      items: items.map((item) => ({
        id: item.id,
        path: item.path,
        name: item.name,
        kind: item.kind,
        createdAt: item.createdAt,
      })),
    }
    if (this.storage) {
      this.storage.writeJson(`${sessionId}.json`, payload)
      return
    }
    writeJsonFileAtomic(this.storePath(sessionId), payload)
  }

  /** 会话移除时清理加密引用索引（明文模式仍由会话目录清理）。 */
  removeSession(sessionId: string): void {
    validateSessionId(sessionId)
    if (this.storage) this.storage.delete(`${sessionId}.json`)
  }
}
