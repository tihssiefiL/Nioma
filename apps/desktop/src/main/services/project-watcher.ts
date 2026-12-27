import { watch, type FSWatcher } from 'node:fs'
import type { FileChangeNotice, ProjectLinkedRoot, ProjectWorkspaceBinding } from '@nioma/protocol'
import { IGNORED_DIRS } from './file-service'
import { isFilesystemRoot } from './workspace'
import {
  effectiveLinkedRoots,
  isWorkspacePending,
  workspaceRootOf,
} from './workspace-authorization'

/**
 * 监听项目根目录（以及项目引用工作区的目录），把磁盘上的变化（文件管理器删除/
 * 新增/改名、外部编辑器保存、切换分支）去抖后交给上层推给渲染层。
 *
 * 为什么需要它：目录树只在切换项目、应用内新建/导入/删除、Agent 一轮跑完时重拉，
 * 外部改动没有任何触发点，删掉的文件会一直留在树里。
 */

/** 一次拖入多个文件或 git 操作会连抛大量事件，合并成一次刷新就够。 */
const DEFAULT_DEBOUNCE_MS = 250
/**
 * 挂载后静默窗口：macOS 的 FSEvents 会在 watch 启动瞬间重放历史事件
 * （实测启动后 10ms 内就会送来根目录名和已有子目录的 rename），
 * 不丢掉就会在刚打开项目时刷出一次假变更。这期间目录树刚拉过，丢掉不会造成可见陈旧。
 */
const DEFAULT_ARMING_MS = 400
/** 通知里只带前若干条路径：渲染层要的是“该刷新了”，不是完整事件流水。 */
const MAX_PATHS = 40
/** 与目录树保持一致的忽略项（git 元数据、系统元数据如 .DS_Store 不构成可见变化）。 */
const IGNORED_NAMES = new Set(['.DS_Store'])

export interface WatchedProject {
  id: string
  root: string
  /** 引用工作区：只监听目录引用；文件引用不产生目录变化通知。 */
  linkedRoots?: ProjectLinkedRoot[]
  workspaceBinding?: ProjectWorkspaceBinding
}

interface WatchEntry {
  id: string
  root: string
  watcher: FSWatcher
  /** 静默窗口结束时间：早于它的回调是重放事件，直接丢弃。 */
  armedAt: number
  /** 去抖窗口内累积的相对路径。 */
  pending: Set<string>
  /** 收到过拿不到路径的事件（filename 为空）：此时仍要刷新，只是不带路径。 */
  unknown: boolean
  timer: ReturnType<typeof setTimeout> | null
}

function toRelative(filename: string): string | null {
  const rel = filename.split('\\').join('/').replace(/^\.\//, '')
  if (!rel) return null

  for (const segment of rel.split('/')) {
    if (!segment) continue
    if (IGNORED_DIRS.has(segment) || IGNORED_NAMES.has(segment)) return null
  }

  return rel
}

export class ProjectWatcher {
  private readonly entries = new Map<string, WatchEntry>()

  constructor(
    private readonly emit: (notice: FileChangeNotice) => void,
    private readonly debounceMs: number = DEFAULT_DEBOUNCE_MS,
    private readonly armingMs: number = DEFAULT_ARMING_MS,
  ) {}

  private key(id: string, root: string): string {
    return `${id}\u0000${root}`
  }

  /** 让监听集合与项目列表一致：项目根与引用目录各自一份监听，移除的释放。 */
  sync(projects: WatchedProject[]): void {
    const wanted = new Map<string, { id: string; root: string }>()

    for (const project of projects) {
      // 待重新绑定/授权的工作区不建立目录监听（不自动监视原工作区文件变化）。
      if (isWorkspacePending(project)) continue
      const root = workspaceRootOf(project)
      wanted.set(this.key(project.id, root), { id: project.id, root })
      for (const link of effectiveLinkedRoots(project)) {
        if (link.kind !== 'dir') continue
        wanted.set(this.key(project.id, link.path), { id: project.id, root: link.path })
      }
    }

    for (const [key, entry] of this.entries) {
      if (!wanted.has(key) || wanted.get(key)?.root !== entry.root) this.close(key)
    }

    for (const [key, item] of wanted) {
      if (!this.entries.has(key)) this.open(key, item.id, item.root)
    }
  }

  dispose(): void {
    for (const key of [...this.entries.keys()]) this.close(key)
  }

  private open(key: string, id: string, root: string): void {
    // 整个卷的递归监听不挂：项目根是盘符根时（用户直接把 C:\ 当项目打开），
    // 全盘事件会不停触发刷新，而每次刷新都要重新遍历一次目录树。
    if (isFilesystemRoot(root)) return

    let watcher: FSWatcher
    try {
      watcher = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
        this.record(key, filename === null ? null : String(filename))
      })
    } catch {
      // 根目录不可读（外置盘被拔掉、权限不足）：跳过监听比抛错到 UI 更有用。
      return
    }

    // 目录被删除或移动后 watcher 会报错并失效；等下次 sync 再重新挂上。
    watcher.on('error', () => this.close(key))
    this.entries.set(key, {
      id,
      root,
      watcher,
      armedAt: Date.now() + this.armingMs,
      pending: new Set(),
      unknown: false,
      timer: null,
    })
  }

  private record(key: string, filename: string | null): void {
    const entry = this.entries.get(key)
    if (!entry) return
    if (Date.now() < entry.armedAt) return

    if (filename === null) {
      entry.unknown = true
    } else {
      const rel = toRelative(filename)
      if (rel === null) return
      if (entry.pending.size < MAX_PATHS) entry.pending.add(rel)
    }

    if (entry.timer !== null) return
    entry.timer = setTimeout(() => {
      entry.timer = null
      this.flush(key)
    }, this.debounceMs)
  }

  private flush(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return

    const paths = [...entry.pending].slice(0, MAX_PATHS)
    const unknown = entry.unknown
    entry.pending.clear()
    entry.unknown = false

    // 只变在被忽略的目录里（node_modules、.git）：目录树不会因此改变，不打扰渲染层。
    if (paths.length === 0 && !unknown) return
    this.emit({ projectId: entry.id, paths })
  }

  private close(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return

    this.entries.delete(key)
    if (entry.timer !== null) clearTimeout(entry.timer)
    try {
      entry.watcher.close()
    } catch {
      // 已经关闭或句柄失效：无需处理。
    }
  }
}
