/**
 * 结果验收 / 恢复证据使用的受限文件快照探针（第十一轮 P0）。
 *
 * 旧实现直接在 agent.ts 里 `readFileSync(resolve(path), 'utf8')`：
 * - 相对路径按 utilityProcess 的进程 cwd 解析，而不是任务工作目录；
 * - 没有经过 WorkspaceGrant 检查，软链接 / ../ 可以读到项目外文件；
 * - 没有大小上限，也没有二进制判断，同步读取会阻塞事件循环；
 * - 结果汇总阶段可能读回被工具明确拒绝访问的文件。
 *
 * 这里把「路径解析 + 授权校验 + 异步受限读取」收在一处：
 * 1. 路径用与 read/edit/write 工具相同的 `resolveWorkspacePath`（基于任务 cwd）；
 * 2. 用 `checkGrantAccess` 复用授权根、有效期、撤销状态与限定文件集合规则；
 * 3. 未授权目标不会被 stat / 读取；
 * 4. 先异步 stat 确认普通文件与大小上限，再异步读取并做二进制检测；
 * 5. 结果汇总阶段只查内存快照，不再产生任何文件 I/O。
 *
 * 它只用来核对「某个已授权文件最终内容是什么」，不是通用文件读取接口。
 */

import { open, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { checkGrantAccess, resolveWorkspacePath, type WorkspaceGrant } from './workspace'

/** 证据快照的单文件大小上限（与常见源码/配置文件匹配，避免读入大产物与二进制）。 */
export const EVIDENCE_MAX_FILE_BYTES = 512 * 1024

export interface EvidenceFileStat {
  isFile(): boolean
  size: number
}

export interface FileEvidenceIo {
  /** 解析真实路径；目标不存在时返回「最近存在祖先的真实路径 + 剩余路径」。 */
  realpath(path: string): Promise<string>
  stat(path: string): Promise<EvidenceFileStat>
  /** 读取受限大小的文本内容；超大、二进制或读失败返回 null。 */
  readText(path: string, maxBytes: number): Promise<string | null>
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: string }).code === 'ENOENT')
}

async function realpathWithMissingTail(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!isNotFound(error)) return resolve(path)
  }
  // 目标不存在：把最近存在的祖先真实化，再把剩余段拼回去（与 workspace.toReal 一致）。
  const tail: string[] = []
  let current = resolve(path)
  for (;;) {
    const parent = dirname(current)
    if (parent === current) return resolve(path)
    tail.unshift(basename(current))
    current = parent
    try {
      const realAncestor = await realpath(current)
      return tail.length > 0 ? join(realAncestor, ...tail) : realAncestor
    } catch (error) {
      if (!isNotFound(error)) return resolve(path)
    }
  }
}

const DEFAULT_IO: FileEvidenceIo = {
  realpath: realpathWithMissingTail,
  stat: async (path) => {
    const info = await stat(path)
    return { isFile: () => info.isFile(), size: info.size }
  },
  readText: async (path, maxBytes) => {
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(path, 'r')
      const info = await handle.stat()
      if (!info.isFile() || info.size > maxBytes) return null
      const buffer = Buffer.allocUnsafe(maxBytes + 1)
      const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0)
      if (bytesRead > maxBytes) return null
      const slice = buffer.subarray(0, bytesRead)
      // 含 NUL 字节按二进制处理：恢复证据只对文本有意义。
      if (slice.subarray(0, 4096).includes(0)) return null
      return slice.toString('utf8')
    } catch {
      return null
    } finally {
      await handle?.close().catch(() => undefined)
    }
  },
}

export interface AuthorizedEvidenceSnapshot {
  /** 只查内存快照；任何未在快照里的路径一律返回 null（不发起文件读取）。 */
  probe: { readFile: (path: string) => string | null }
  /** 实际被授权并读取成功的规范化路径（诊断/测试用）。 */
  readPaths: string[]
  /** 因未授权 / 过期 / 非普通文件 / 超大 / 二进制 / 不可读而未提供内容的路径。 */
  skipped: Array<{ path: string; reason: 'outside' | 'expired' | 'unavailable' }>
}

/**
 * 为一批证据候选路径建立授权受限的内容快照。
 *
 * `paths` 来自工具步骤里的原始路径参数（可能相对、含 ../ 或指向软链接）；
 * 所有路径都按任务工作目录 `cwd` 解析，并经过与工具相同的授权检查。
 */
export async function createAuthorizedEvidenceSnapshot(options: {
  grants: readonly WorkspaceGrant[]
  cwd: string
  paths: readonly string[]
  maxBytes?: number
  io?: Partial<FileEvidenceIo>
}): Promise<AuthorizedEvidenceSnapshot> {
  const io: FileEvidenceIo = { ...DEFAULT_IO, ...options.io }
  const maxBytes = options.maxBytes ?? EVIDENCE_MAX_FILE_BYTES
  const snapshot = new Map<string, string>()
  const readPaths: string[] = []
  const skipped: AuthorizedEvidenceSnapshot['skipped'] = []
  const seen = new Set<string>()

  for (const raw of options.paths) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const lexical = resolve(resolveWorkspacePath(trimmed, options.cwd))
    if (seen.has(lexical)) continue
    seen.add(lexical)

    let real = lexical
    try {
      real = await io.realpath(lexical)
    } catch {
      real = lexical
    }
    // 授权检查在读取之前：未授权 / 过期 / 文件集合外 → 不 stat、不读取内容。
    const access = checkGrantAccess(real, [...options.grants])
    if (!access.ok) {
      skipped.push({ path: lexical, reason: access.reason })
      continue
    }

    let info: EvidenceFileStat
    try {
      info = await io.stat(access.absolute)
    } catch {
      skipped.push({ path: lexical, reason: 'unavailable' })
      continue
    }
    if (!info.isFile() || info.size > maxBytes) {
      skipped.push({ path: lexical, reason: 'unavailable' })
      continue
    }

    let content: string | null
    try {
      content = await io.readText(access.absolute, maxBytes)
    } catch {
      content = null
    }
    if (content === null) {
      skipped.push({ path: lexical, reason: 'unavailable' })
      continue
    }
    // 同一快照同时按「参数解析后的字面路径」与真实路径索引；软链接别名也能命中。
    snapshot.set(lexical, content)
    snapshot.set(access.absolute, content)
    readPaths.push(access.absolute)
  }

  return {
    probe: {
      readFile: (path: string) => {
        const key = resolve(path)
        return snapshot.has(key) ? snapshot.get(key)! : null
      },
    },
    readPaths,
    skipped,
  }
}

/** 从步骤里收集可能需要最终内容核对的路径（失败 edit/write 的目标）。 */
export function collectEvidenceProbePaths(
  steps: ReadonlyArray<{ name: string; status?: string; input?: unknown }>,
): string[] {
  const paths: string[] = []
  for (const step of steps) {
    if (step.status !== 'error') continue
    if (step.name !== 'edit' && step.name !== 'write') continue
    const input = step.input
    if (!input || typeof input !== 'object' || Array.isArray(input)) continue
    const record = input as Record<string, unknown>
    const raw =
      typeof record.path === 'string' && record.path.trim()
        ? record.path
        : typeof record.file_path === 'string' && record.file_path.trim()
          ? record.file_path
          : null
    if (!raw) continue
    // 相对路径若基于工具输入自带的 cwd，则按它解析；否则调用方 cwd 处理。
    const cwd = typeof record.cwd === 'string' && record.cwd.trim() ? record.cwd : undefined
    paths.push(cwd ? resolveWorkspacePath(raw, cwd) : raw)
  }
  return paths
}
