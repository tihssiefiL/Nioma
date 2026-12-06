import type { ProjectSessionStore } from '../services/project-session-store'

/**
 * 会话 ID 的唯一入口校验。
 *
 * 附件与引用两个 IPC 都必须用同一份文案：渲染层拿到的错误提示直接展示给用户，
 * 两处措辞不一致会让人以为是不同故障。
 */
export function assertSession(store: ProjectSessionStore, value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('会话 ID 无效')
  if (!store.getSession(value)) throw new Error('会话不存在，请刷新会话列表')
  return value
}
