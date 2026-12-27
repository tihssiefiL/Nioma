import { randomUUID } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import {
  getStorageCoordinationTestHooks,
  withRootWriteLock,
  StorageWriteLockError,
} from './write-coordinator.ts'

/**
 * 一致存储快照（第二十五轮）。
 *
 * 在持有根写锁的短窗口内把整个加密存储根镜像到同文件系统快照目录：
 * - 原子替换型文件使用硬链接（旧 inode 在后续写入/删除后仍然保留）；
 * - 追加式文件（会话事件日志、Pi 会话记录、追加 JSONL）使用写时复制克隆
 *   （APFS clonefile，失败时退化为普通复制），得到独立于后续追加的点时副本；
 * - 跳过临时文件、锁文件、密钥目录与未纳入备份的远程上传目录；
 * - 镜像过程不解密、不哈希内容，锁持有时间只与文件数量/元数据操作相关。
 *
 * 导出/校验随后只读取快照目录，因此即使 Agent 仍在流式运行也不会产生跨文件
 * 中间态，且不会在长时间导出期间阻塞业务写入。
 */

export interface ConsistentSnapshotHandle {
  rootDir: string
  snapshotRoot: string
  files: number
  bytes: number
  clonedFiles: number
  linkedFiles: number
  captureMs: number
  dispose(): void
}

const SNAPSHOT_SKIP_DIRS = new Set(['keys', 'remote-uploads'])
const SNAPSHOT_SKIP_NAMES = new Set([
  'write-coordinator.lock',
  'restore.lock',
  'restore-journal.json',
  'restore-failure.json',
])

function shouldSkipFile(rel: string, name: string): boolean {
  if (SNAPSHOT_SKIP_NAMES.has(name)) return true
  if (name.endsWith('.lock') || name.endsWith('.tmp') || name.includes('.tmp-')) return true
  if (name.startsWith('.restore-tmp-')) return true
  if (rel.startsWith('state/') && /\.(lock|journal)$/.test(name)) return true
  return false
}

/** 追加会在原 inode 上增长的文件：必须使用独立副本，不能硬链接。 */
function isAppendMutableFile(rel: string, name: string): boolean {
  if (rel.startsWith('sessions/')) return true
  if (rel.startsWith('pi-transcripts/')) return true
  if (name.endsWith('.jsonl')) return true
  if (name.endsWith('.append.enc') || name.endsWith('.append.enc.idx')) return true
  if (name.endsWith('.idx')) return true
  return false
}

function cloneFileCoW(source: string, target: string): void {
  try {
    copyFileSync(source, target, constants.COPYFILE_FICLONE)
    return
  } catch {
    /* 文件系统不支持写时复制克隆时退化为普通复制（仍是独立副本） */
  }
  copyFileSync(source, target)
}

export function captureConsistentStorageSnapshot(
  rootDirInput: string,
  options: { timeoutMs?: number } = {},
): ConsistentSnapshotHandle {
  const rootDir = resolve(rootDirInput)
  if (!existsSync(join(rootDir, 'state', 'storage-state.json'))) {
    throw new Error('无法建立一致快照：存储根目录缺少初始化状态')
  }
  const snapshotRoot = join(
    dirname(rootDir),
    `.${basename(rootDir)}.snapshot-${randomUUID()}`,
  )
  const startedAt = Date.now()
  let files = 0
  let bytes = 0
  let clonedFiles = 0
  let linkedFiles = 0
  let created = false
  mkdirSync(snapshotRoot, { recursive: false, mode: 0o700 })
  created = true
  const dispose = (): void => {
    if (!created) return
    created = false
    try {
      // 只删除本次创建的快照目录（包含硬链接/克隆副本，不影响源存储）。
      rmSync(snapshotRoot, { recursive: true, force: true })
    } catch {
      /* 清理失败不掩盖导出结果 */
    }
  }
  try {
    withRootWriteLock(
      rootDir,
      () => {
        const hooks = getStorageCoordinationTestHooks()
        hooks?.onSnapshotLocked?.({ rootDir, snapshotRoot })
        const walk = (relDir: string): void => {
          const srcDir = relDir ? join(rootDir, relDir) : rootDir
          const dstDir = relDir ? join(snapshotRoot, relDir) : snapshotRoot
          mkdirSync(dstDir, { recursive: true, mode: 0o700 })
          let entries
          try {
            entries = readdirSync(srcDir, { withFileTypes: true })
          } catch {
            return
          }
          for (const entry of entries) {
            const rel = relDir ? `${relDir}/${entry.name}` : entry.name
            if (!relDir && SNAPSHOT_SKIP_DIRS.has(entry.name)) continue
            if (entry.isDirectory()) {
              walk(rel)
              continue
            }
            if (entry.isSymbolicLink()) continue
            if (!entry.isFile()) continue
            if (shouldSkipFile(rel, entry.name)) continue
            const src = join(srcDir, entry.name)
            const dst = join(dstDir, entry.name)
            let st
            try {
              st = lstatSync(src)
            } catch {
              continue
            }
            if (!st.isFile()) continue
            let handled = false
            if (!isAppendMutableFile(rel, entry.name)) {
              try {
                linkSync(src, dst)
                linkedFiles += 1
                handled = true
              } catch {
                handled = false
              }
            }
            if (!handled) {
              try {
                cloneFileCoW(src, dst)
                clonedFiles += 1
              } catch {
                continue
              }
            }
            files += 1
            try {
              bytes += statSync(dst).size
            } catch {
              /* ignore */
            }
          }
        }
        walk('')
        hooks?.onSnapshotMirrored?.({ files, bytes })
      },
      { purpose: 'storage-snapshot', timeoutMs: options.timeoutMs ?? 3_000 },
    )
  } catch (error) {
    dispose()
    if (error instanceof StorageWriteLockError) throw error
    throw error
  }
  return {
    rootDir,
    snapshotRoot,
    files,
    bytes,
    clonedFiles,
    linkedFiles,
    captureMs: Date.now() - startedAt,
    dispose,
  }
}

/** 仅供诊断/测试：快照目录内相对路径集合。 */
export function listSnapshotFiles(snapshotRoot: string): string[] {
  const result: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) result.push(relative(snapshotRoot, full).split(sep).join('/'))
    }
  }
  if (existsSync(snapshotRoot)) walk(snapshotRoot)
  return result.sort()
}
