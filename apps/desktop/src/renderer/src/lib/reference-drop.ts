/**
 * 拖拽分流：决定哪些文件复制进会话目录、哪些只保留引用。
 *
 * 抽成纯函数是因为拖拽事件本身在 vitest（node 环境）里无法模拟：
 * Playwright / jsdom 构造的 `DataTransfer` 拿不到本地路径。这里只做决策，
 * 组件负责收集候选、调用 IPC。
 */

export type DropKind = 'file' | 'dir'

export interface DropCandidate {
  /** `webUtils.getPathForFile` 的结果；拿不到本地路径时为空串。 */
  path: string
  kind: DropKind
  /** 字节数；目录固定传 0。 */
  size: number
}

export type DropRejection = 'no-path' | 'over-limit'

export interface DropPlan {
  /** 走附件复制（小文件）。 */
  uploads: string[]
  /** 走路径引用（目录与大文件）。 */
  references: string[]
  rejected: Array<{ path: string; reason: DropRejection }>
}

export interface DropLimits {
  /** 单个文件允许复制的上限；超过则转为引用。 */
  maxBytes: number
  /** 该会话已有的引用条数。 */
  existingRefs: number
  existingPaths?: ReadonlySet<string>
  /** 每个会话的引用上限。 */
  maxReferences: number
}

/**
 * 目录一律引用：既不能廉价判断是否为空，也不该把一个目录整树复制进会话。
 * 空目录允许引用——用户可能先建引用、再往里放文件。
 */
export function planDrop(candidates: readonly DropCandidate[], limits: DropLimits): DropPlan {
  const plan: DropPlan = { uploads: [], references: [], rejected: [] }
  let referenceCount = limits.existingRefs

  for (const candidate of candidates) {
    if (!candidate.path) {
      plan.rejected.push({ path: candidate.path, reason: 'no-path' })
      continue
    }

    if (candidate.kind === 'dir' || candidate.size > limits.maxBytes) {
      if (plan.references.includes(candidate.path)) continue
      if (limits.existingPaths?.has(candidate.path)) {
        plan.references.push(candidate.path)
        continue
      }
      if (referenceCount >= limits.maxReferences) {
        plan.rejected.push({ path: candidate.path, reason: 'over-limit' })
        continue
      }
      referenceCount += 1
      plan.references.push(candidate.path)
      continue
    }

    plan.uploads.push(candidate.path)
  }

  return plan
}

/** 仅按项目根下的完整路径匹配，不能用同名或同内容推定项目归属。 */
export function projectDropPath(path: string, root?: string): string | null {
  if (!root || !path) return null
  const windows = root.includes('\\')
  const normalize = (value: string) => (windows ? value.replaceAll('\\', '/') : value).replace(/\/+$/, '')
  const base = normalize(root)
  const absolute = normalize(path)
  if (absolute === base) return ''
  if (!absolute.startsWith(base + '/')) return null
  const relative = absolute.slice(base.length + 1)
  return relative.split('/').some(part => !part || part === '..' || part === '.') ? null : relative
}
