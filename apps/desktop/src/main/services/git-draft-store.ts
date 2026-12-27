import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'
import type { ProtectedFileStorage } from '../storage/protected-file-storage'
import { writeJsonFileAtomic } from '../storage/safe-file'

export interface StoredGitCommitDraft {
  message: string
  stageAll: boolean
  amend: boolean
}

const MAX_GIT_DRAFTS = 20
const MAX_GIT_DRAFT_CHARS = 10_000

function isDraft(value: unknown): value is StoredGitCommitDraft {
  if (typeof value !== 'object' || value === null) return false
  const draft = value as Record<string, unknown>
  return (
    typeof draft.message === 'string' &&
    typeof draft.stageAll === 'boolean' &&
    typeof draft.amend === 'boolean'
  )
}

export function sanitizeStoredGitDrafts(value: unknown): Record<string, StoredGitCommitDraft> {
  if (typeof value !== 'object' || value === null) return {}
  const result: Record<string, StoredGitCommitDraft> = {}
  for (const [projectId, draft] of Object.entries(value as Record<string, unknown>)) {
    if (!projectId || !isDraft(draft)) continue
    const message = draft.message.slice(0, MAX_GIT_DRAFT_CHARS)
    if (!message && !draft.stageAll && !draft.amend) continue
    result[projectId] = { message, stageAll: draft.stageAll, amend: draft.amend }
  }
  return result
}

/**
 * Git 提交信息草稿的主进程存储（第二十二轮）。
 * 默认落明文 git-drafts.json（与其它配置同口径）；隔离加密实验模式走统一加密存储，
 * 替换 renderer localStorage 中的敏感草稿，避免留在 Chromium 配置目录。
 */
export class GitDraftStore {
  private readonly storePath: string
  private readonly storage: ProtectedFileStorage | undefined
  private loadError: Error | null = null

  constructor(
    storePath: string = join(getConfigDir(), 'git-drafts.json'),
    storage?: ProtectedFileStorage,
  ) {
    this.storePath = storePath
    this.storage = storage
  }

  private readRaw(): unknown {
    if (this.storage) {
      try {
        const parsed = this.storage.readJsonOrNull<unknown>('git-drafts.json')
        this.loadError = null
        return parsed
      } catch (error) {
        this.loadError = error instanceof Error ? error : new Error(String(error))
        return null
      }
    }
    if (!existsSync(this.storePath)) return null
    try {
      return JSON.parse(readFileSync(this.storePath, 'utf8')) as unknown
    } catch {
      return null
    }
  }

  all(): Record<string, StoredGitCommitDraft> {
    return sanitizeStoredGitDrafts(this.readRaw())
  }

  set(projectId: string, draft: unknown): Record<string, StoredGitCommitDraft> {
    if (typeof projectId !== 'string' || !projectId) throw new Error('无效的项目 ID')
    const current = this.all()
    if (draft === null || draft === undefined) {
      delete current[projectId]
    } else {
      if (!isDraft(draft)) throw new Error('无效的草稿结构')
      const message = draft.message.slice(0, MAX_GIT_DRAFT_CHARS)
      if (message || draft.stageAll || draft.amend) {
        delete current[projectId]
        current[projectId] = { message, stageAll: draft.stageAll, amend: draft.amend }
        const keys = Object.keys(current)
        while (keys.length > MAX_GIT_DRAFTS) {
          const oldest = keys.shift()
          if (oldest) delete current[oldest]
        }
      } else {
        delete current[projectId]
      }
    }
    if (this.storage) {
      if (this.loadError) {
        throw new Error(`加密 Git 草稿存储不可写：${this.loadError.message}`)
      }
      this.storage.writeJson('git-drafts.json', current)
    } else {
      writeJsonFileAtomic(this.storePath, current)
    }
    return current
  }
}
