import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertGitPreferences,
  DEFAULT_GIT_PREFERENCES,
  sanitizeGitPreferences,
  type GitPreferences,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

/**
 * Git 行为偏好：提交规范、同步策略、生成信息用的模型。
 *
 * 独立于 `ui.json`：这些不是界面状态，而是「提交应该长什么样」的规则。
 * 读时宽容（坏字段回落默认），写时严格（非法值直接拒绝），和 UiPrefsStore
 * 保持同一套取舍，避免手改配置把设置页弄崩。
 */
export class GitPrefsStore {
  private readonly storePath: string

  constructor(storePath: string = join(getConfigDir(), 'git.json')) {
    this.storePath = storePath
  }

  get(): GitPreferences {
    if (!existsSync(this.storePath)) return { ...DEFAULT_GIT_PREFERENCES }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      return sanitizeGitPreferences(parsed)
    } catch {
      return { ...DEFAULT_GIT_PREFERENCES }
    }
  }

  /** 局部更新：显式传 undefined 的字段保留原值，不会被默认值覆盖。 */
  set(patch: Partial<GitPreferences>): GitPreferences {
    const current = this.get()
    const merged: Record<string, unknown> = { ...current }
    for (const [key, value] of Object.entries(patch)) {
      // undefined 表示「清掉这个可选字段」（例如把生成渠道改回自动），
      // 不能当成「没传」——否则界面上清空后磁盘还留着旧值。
      if (value === undefined) delete merged[key]
      else merged[key] = value
    }
    const next = assertGitPreferences(merged)
    writeJsonFileAtomic(this.storePath, next)
    return next
  }
}
