/**
 * Git 提交信息草稿。
 *
 * 面板在切 Tab 时会被卸载，切项目也会重建组件；把草稿放在组件外面按项目 id
 * 保存，才能做到「切走再回来还在」。写盘走 localStorage 并做防抖，输入过程
 * 不会每一帧都碰磁盘；提交成功后由调用方显式清掉。
 *
 * 按项目分桶而不是全局一份：切到另一个仓库时看到的是那个仓库自己的草稿，
 * 不会把 A 项目的说明提交到 B 项目里。
 */

export interface GitCommitDraft {
  message: string
  stageAll: boolean
  amend: boolean
}

export const GIT_DRAFT_STORAGE_KEY = 'nioma.gitCommitDrafts'
/** 最多保留多少个项目的草稿，避免长期使用后无限增长。 */
export const MAX_GIT_DRAFTS = 20
/** 单条提交信息的保存上限；超长内容截断而不是整体丢弃。 */
export const MAX_GIT_DRAFT_CHARS = 10_000
const FLUSH_DELAY_MS = 300

function isDraft(value: unknown): value is GitCommitDraft {
  if (typeof value !== 'object' || value === null) return false
  const draft = value as Record<string, unknown>
  return (
    typeof draft.message === 'string' &&
    typeof draft.stageAll === 'boolean' &&
    typeof draft.amend === 'boolean'
  )
}

/**
 * 清洗持久化的草稿表：坏条目直接丢掉，消息超长截断。
 * 纯函数，便于单测；读盘不因为一条脏数据把整表清空。
 */
export function sanitizeGitCommitDrafts(value: unknown): Record<string, GitCommitDraft> {
  if (typeof value !== 'object' || value === null) return {}
  const result: Record<string, GitCommitDraft> = {}
  for (const [projectId, draft] of Object.entries(value as Record<string, unknown>)) {
    if (!projectId || !isDraft(draft)) continue
    const message = draft.message.slice(0, MAX_GIT_DRAFT_CHARS)
    // 空草稿没有保存价值：只勾了选项但没写字，也不值得占一个桶。
    if (!message && !draft.stageAll && !draft.amend) continue
    result[projectId] = { message, stageAll: draft.stageAll, amend: draft.amend }
  }
  return result
}

let cache: Map<string, GitCommitDraft> | null = null
let flushTimer: ReturnType<typeof setTimeout> | null = null

function storage(): Storage | null {
  try {
    return typeof globalThis.localStorage === 'undefined' ? null : globalThis.localStorage
  } catch {
    return null
  }
}

function readAll(): Map<string, GitCommitDraft> {
  if (cache) return cache
  cache = new Map()
  try {
    const raw = storage()?.getItem(GIT_DRAFT_STORAGE_KEY)
    if (raw) {
      const parsed = sanitizeGitCommitDrafts(JSON.parse(raw))
      for (const [projectId, draft] of Object.entries(parsed)) cache.set(projectId, draft)
    }
  } catch {
    // 读不动就当作没有草稿，不影响面板本身。
  }
  return cache
}

function flush(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  const store = storage()
  const drafts = readAll()
  if (!store) return
  const entries = [...drafts.entries()].slice(-MAX_GIT_DRAFTS)
  try {
    if (entries.length === 0) store.removeItem(GIT_DRAFT_STORAGE_KEY)
    else store.setItem(GIT_DRAFT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // 配额满或隐私模式：草稿没了也不该打断提交。
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null) clearTimeout(flushTimer)
  flushTimer = setTimeout(flush, FLUSH_DELAY_MS)
}

export function readGitCommitDraft(projectId: string): GitCommitDraft | null {
  const draft = readAll().get(projectId)
  return draft ? { ...draft } : null
}

/** 写入一个项目的草稿；空草稿等于删除该桶，并把最近使用的排到末尾。 */
export function writeGitCommitDraft(projectId: string, draft: GitCommitDraft): void {
  const drafts = readAll()
  const next: GitCommitDraft = {
    message: draft.message.slice(0, MAX_GIT_DRAFT_CHARS),
    stageAll: draft.stageAll,
    amend: draft.amend,
  }
  drafts.delete(projectId)
  if (next.message || next.stageAll || next.amend) {
    drafts.set(projectId, next)
    while (drafts.size > MAX_GIT_DRAFTS) {
      const oldest = drafts.keys().next().value
      if (oldest === undefined) break
      drafts.delete(oldest)
    }
  }
  scheduleFlush()
}

export function clearGitCommitDraft(projectId: string): void {
  const drafts = readAll()
  if (!drafts.delete(projectId)) return
  scheduleFlush()
}

/** 立即落盘；离开页面前或测试里用。 */
export function flushGitCommitDrafts(): void {
  flush()
}

/** 只给测试用：丢掉模块内缓存，让下一次读取重新从存储加载。 */
export function resetGitCommitDraftCacheForTests(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  cache = null
}
