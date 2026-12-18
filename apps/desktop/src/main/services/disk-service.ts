import { randomUUID } from 'node:crypto'
import { chmod, link, lstat, open, readdir, realpath, unlink, utimes, type FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { DiskFile, DiskGroup, DiskReport, DiskTrashResult } from '@nioma/protocol'
import type { ProjectSessionStore } from './project-session-store'

type Candidate = { path: string; identity: string; version: string; sessionId: string; canTrash: boolean }
type Recovery = { handle: FileHandle; path: string; parent: string; identity: string }
type Store = Pick<ProjectSessionStore, 'listProjects' | 'listAllSessions'>

export class DiskService {
  private batches = new Map<string, Recovery[]>()
  private retained = 0
  private scanRevision = 0
  private candidates = new Map<string, Candidate>()

  constructor(private root: string, private store: Store, private move: (path: string) => Promise<void>) {}

  async scan(): Promise<DiskReport> {
    const revision = ++this.scanRevision
    const projects = new Map(this.store.listProjects().map(p => [p.id, p.name]))
    const sessions = new Map(this.store.listAllSessions().map(s => [s.id, s]))
    const groups = new Map<string, DiskGroup>()
    const candidates = new Map<string, Candidate>()
    let skipped = 0
    const cutoff = Date.now() - 86400000
    const walk = async (parts: string[]): Promise<void> => {
      const path = resolve(this.root, ...parts)
      try {
        const stat = await lstat(path)
        if (stat.isDirectory()) {
          for (const name of await readdir(path)) await walk([...parts, name])
          return
        }
        if (!stat.isFile()) { skipped++; return }
        const [base, id, folder] = parts
        const sessionId = base === 'sessions' ? id ?? '' : ''
        const session = sessions.get(sessionId)
        const source = base === 'spill' ? '工具缓存' : base === 'logs' ? '终端日志'
          : folder === 'generated' ? '生成文件' : folder === 'uploads' ? '附件' : '会话数据'
        const group: DiskGroup = groups.get(sessionId) ?? {
          projectId: session?.projectId ?? (sessionId ? 'unknown' : 'shared'),
          project: session ? projects.get(session.projectId) ?? '未知项目' : sessionId ? '未关联会话' : '共享数据',
          sessionId, title: session?.title || sessionId || '共享数据', files: [],
        }
        groups.set(sessionId, group)
        const file: DiskFile = {
          fileId: randomUUID(),
          path: parts.slice(sessionId ? 2 : 0).join('/') || parts.join('/'),
          bytes: stat.size, modified: stat.mtimeMs, source,
        }
        const old = stat.mtimeMs < cutoff
        if ((source === '生成文件' && parts.length >= 4 && session?.status === 'idle') ||
            (source === '工具缓存' && old && parts.length === 3 && path.endsWith('.txt')) ||
            (source === '终端日志' && old && parts.length === 3 && /^\d{4}-\d\d-\d\d\.jsonl$/.test(folder ?? ''))) {
          file.trashId = file.fileId
        }
        candidates.set(file.fileId, { path, sessionId, identity: identity(stat), version: version(stat), canTrash: !!file.trashId })
        group.files.push(file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') skipped++
      }
    }
    await walk(['sessions'])
    await walk(['spill'])
    // Check the intermediate directory too, without walking unrelated logs.
    try {
      if ((await lstat(join(this.root, 'logs'))).isDirectory()) await walk(['logs', 'terminal'])
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') skipped++
    }
    if (revision === this.scanRevision) this.candidates = candidates
    return { groups: [...groups.values()], skipped }
  }

  private async matches(item: Candidate, root: string, action: 'open' | 'trash'): Promise<boolean> {
    const stat = await lstat(item.path)
    // 默认应用可能更新元数据，日志也可能追加内容。仅清理要求版本完全一致。
    return stat.isFile() && identity(stat) === item.identity &&
      (action === 'open' || version(stat) === item.version) &&
      await realpath(item.path) === join(root, item.path.slice(resolve(this.root).length))
  }

  async resolveFile(id: unknown): Promise<string | undefined> {
    const item = typeof id === 'string' && this.candidates.get(id)
    if (!item) return
    try {
      if (await this.matches(item, await realpath(this.root), 'open')) return item.path
    } catch { /* File disappeared or permissions changed after scanning. */ }
  }

  private async release(entries: Recovery[]): Promise<void> {
    await Promise.all(entries.map(entry => entry.handle.close().catch(() => {})))
    this.retained -= entries.length
  }

  async trash(ids: unknown): Promise<DiskTrashResult> {
    const entries: Recovery[] = []
    const result: DiskTrashResult = { moved: 0, bytes: 0 }
    if (!Array.isArray(ids) || !ids.length || ids.length > this.candidates.size) return result
    const root = await realpath(this.root)
    for (const id of ids) {
      const item = this.candidates.get(id)
      if (!item?.canTrash) continue
      // Limit open descriptors across concurrent batches. Never move an item without recovery.
      if (this.retained >= 256) break
      this.retained++
      this.candidates.delete(id)
      let handle: FileHandle | undefined
      let kept = false
      try {
        if (!await this.matches(item, root, 'trash')) continue
        const parent = dirname(item.path)
        const parentId = identity(await lstat(parent))
        handle = await open(item.path, 'r')
        const stat = await handle.stat()
        if (identity(stat) !== item.identity || version(stat) !== item.version) continue
        if (item.sessionId && !this.store.listAllSessions().some(s => s.id === item.sessionId && s.status === 'idle')) continue
        await this.move(item.path)
        entries.push({ handle, path: item.path, parent: join(root, relative(this.root, parent)), identity: parentId })
        kept = true
        result.moved++
        result.bytes += stat.size
      } catch { /* Report partial success and rescan. */ }
      finally {
        if (!kept) {
          await handle?.close().catch(() => {})
          this.retained--
        }
      }
    }
    if (entries.length) {
      const id = randomUUID()
      this.batches.set(id, entries)
      result.undoId = id
      setTimeout(() => {
        if (this.batches.delete(id)) void this.release(entries)
      }, 5_000).unref()
    }
    return result
  }

  async undo(id: unknown): Promise<number> {
    if (typeof id !== 'string') return 0
    const entries = this.batches.get(id)
    if (!entries) return 0
    this.batches.delete(id)
    let restored = 0
    try {
      for (const entry of entries) {
        const parent = dirname(entry.path)
        try {
          if (await realpath(parent) !== entry.parent || identity(await lstat(parent)) !== entry.identity) continue
          const stat = await entry.handle.stat()
          const temp = join(parent, '.nioma-restore-' + randomUUID())
          const output = await open(temp, 'wx', 0o600)
          try {
            await pipeline(entry.handle.createReadStream({ start: 0 }), output.createWriteStream())
            await chmod(temp, stat.mode & 0o777)
            await utimes(temp, stat.atime, stat.mtime)
            // Publish only complete files. link fails atomically if the name is already taken.
            await link(temp, entry.path)
            restored++
          } finally {
            await output.close().catch(() => {})
            await unlink(temp).catch(() => {})
          }
        } catch { /* The original remains in the system trash. */ }
      }
    } finally {
      await this.release(entries)
    }
    return restored
  }
}

function identity(stat: import('node:fs').Stats): string {
  return [stat.dev, stat.ino, stat.birthtimeMs].join('/')
}

function version(stat: import('node:fs').Stats): string {
  return [stat.size, stat.ctimeMs, stat.mtimeMs].join('/')
}
