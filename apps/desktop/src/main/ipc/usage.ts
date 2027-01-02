import {
  USAGE_IPC,
  isUsageRange,
  isUsageSource,
  type UsageQuery,
  type UsageSummary,
} from '@nioma/protocol'
import type { UsageService } from '../services/usage-service'
import type { CoreIpcRouter } from '../core/ipc-router'

function parseQuery(raw: unknown): UsageQuery {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const range = isUsageRange(value.range) ? value.range : '30d'
  const query: UsageQuery = { range }
  if (typeof value.now === 'number' && Number.isFinite(value.now)) query.now = value.now
  if (typeof value.projectId === 'string' && value.projectId) query.projectId = value.projectId
  if (typeof value.channelId === 'string' && value.channelId) query.channelId = value.channelId
  if (typeof value.modelId === 'string' && value.modelId) query.modelId = value.modelId
  if (isUsageSource(value.source)) query.source = value.source
  return query
}

/**
 * 设置页「用量统计」的只读查询。
 *
 * 回填与聚合都在服务里完成；这里只校验参数形状，避免渲染层塞进无界对象。
 */
export function registerUsageIpc(service: UsageService, router: CoreIpcRouter): void {
  router.handle(USAGE_IPC.SUMMARY, async (_event, raw: unknown): Promise<UsageSummary> => {
    const query = parseQuery(raw)
    return await service.summary(query)
  })
}
