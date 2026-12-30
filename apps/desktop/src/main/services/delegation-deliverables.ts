/**
 * 子 Agent 交付物汇总（第二十三轮第三阶段）。
 *
 * delegate_* 工具的结构化结果里带 `delivery.changedFiles`（来自子会话真实
 * ChangeCollector 记录）。父会话把这些真实改动汇总为 source='host' 的交付物，
 * 与父会话自己的改动和模型声明分开保留、按路径去重；不从子 Agent 的文字结论
 * 推断交付物，也不把失败子任务的空清单当成交付。
 */
import { MAX_DELIVERABLES, type TurnDeliverable } from '@nioma/protocol'

export function collectDelegatedDeliverables(result: unknown): TurnDeliverable[] {
  if (typeof result !== 'object' || result === null) return []
  const details = (result as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return []
  const results = (details as { results?: unknown }).results
  if (!Array.isArray(results)) return []
  const out: TurnDeliverable[] = []
  for (const raw of results) {
    if (typeof raw !== 'object' || raw === null) continue
    const item = raw as {
      title?: unknown
      role?: unknown
      delivery?: { changedFiles?: unknown }
    }
    const files = Array.isArray(item.delivery?.changedFiles) ? item.delivery.changedFiles : []
    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '子任务'
    const role = typeof item.role === 'string' && item.role.trim() ? item.role.trim() : ''
    for (const file of files) {
      if (typeof file !== 'string' || !file.trim()) continue
      out.push({
        path: file.trim(),
        note: `子 Agent 交付${role ? `（${role}）` : ''}：${title}`,
        source: 'host',
      })
      if (out.length >= MAX_DELIVERABLES) return out
    }
  }
  return out
}
