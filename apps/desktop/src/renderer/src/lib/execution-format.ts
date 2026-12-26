import type { TimelineEventStatus, TimelineOmissionReason, Usage } from '@nioma/protocol'

export function omissionReasonLabel(reason: TimelineOmissionReason | string | undefined): string {
  switch (reason) {
    case 'request_body_disabled':
      return '未开启「保存模型请求正文」，该请求正文未被记录。可在 设置 → 执行详情 中开启。'
    case 'response_body_disabled':
      return '未开启「保存模型响应正文」，模型回复与思考内容未被记录。可在 设置 → 执行详情 中开启。'
    case 'tool_details_disabled':
      return '未开启「保存工具详细输入输出」，工具参数、结果与文件 diff 未被记录。'
    case 'purged':
      return '详细正文已被清除，仅保留统计信息与事件摘要。'
    case 'expired':
      return '该执行记录已超过保留时间并被自动清理。'
    case 'deleted':
      return '该执行记录已被删除。'
    case 'cleared':
      return '执行记录已被清空。'
    case 'evicted':
      return '该执行记录因超过最大存储空间上限被优先清理。'
    case 'storage_limit':
      return '超过最大存储空间限制，该部分正文未被保存。'
    case 'size_limit':
      return '内容超过单条记录上限，该部分正文未被保存。'
    case 'protected_unavailable':
      return '系统安全存储不可用，详细正文未被保存（不会退回明文存储）。'
    case 'protected_locked':
      return '系统安全存储暂时无法解锁，详细正文暂时无法读取。'
    case 'corrupt':
      return '执行记录内容已损坏，无法读取。'
    case 'missing':
      return '对应的正文内容块不存在，可能已被清理。'
    case 'store_unavailable':
      return '执行记录存储暂时不可用。'
    case 'store_incompatible':
      return '执行记录数据版本高于当前应用支持的版本，当前已只读降级。'
    case 'not_recorded':
    default:
      return '该轮执行详情未被记录（可能未开启执行详情，或属于功能启用前的历史轮次）。'
  }
}

export function omissionReasonShort(reason: TimelineOmissionReason | undefined): string {
  switch (reason) {
    case 'request_body_disabled':
    case 'response_body_disabled':
      return '未记录正文'
    case 'tool_details_disabled':
      return '未记录详情'
    case 'purged':
      return '正文已清除'
    case 'storage_limit':
    case 'size_limit':
      return '超出上限'
    case 'protected_unavailable':
      return '安全存储不可用'
    case 'protected_locked':
      return '暂时无法解密'
    case 'expired':
      return '已过期'
    case 'deleted':
    case 'cleared':
      return '已删除'
    case 'evicted':
      return '容量清理'
    default:
      return '未记录'
  }
}

const tokenFormatter = new Intl.NumberFormat('zh-CN')

export function formatTokens(value: number | undefined | null): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return tokenFormatter.format(Math.max(0, Math.round(value)))
}

export function formatDuration(ms: number | undefined | null): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const value = Math.max(0, ms)
  if (value < 1000) return `${Math.round(value)} ms`
  if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`
  const minutes = Math.floor(value / 60_000)
  const seconds = Math.round((value % 60_000) / 1000)
  return `${minutes} 分 ${seconds} 秒`
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

export function formatContextPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(1)}%`
}

export function formatEventTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return '—'
  return new Date(timestamp).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export function formatEventDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return '—'
  return new Date(timestamp).toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

type Billing = NonNullable<Usage['billing']>

export function formatCost(cost: Billing | null | undefined): string {
  if (!cost) return '—'
  const amount = Math.abs(cost.amount)
  const text = amount > 0 && amount < 0.0001 ? cost.amount.toPrecision(3) : cost.amount.toFixed(4)
  const range =
    cost.upperBound != null && Number.isFinite(cost.upperBound) && cost.upperBound !== cost.amount
      ? `（上限 ${cost.upperBound.toFixed(4)}）`
      : ''
  return `${cost.currency} ${text}${range}`
}

export function costSourceLabel(source: Billing['source']): string {
  if (source === 'reported') return '渠道返回'
  if (source === 'official') return '官方价格预估'
  return '模型目录预估'
}

export function eventStatusLabel(status: TimelineEventStatus | 'pending' | 'cancelled'): string {
  switch (status) {
    case 'running':
    case 'pending':
      return '进行中'
    case 'ok':
      return '完成'
    case 'error':
      return '失败'
    case 'stopped':
    case 'cancelled':
      return '已停止'
    case 'waiting':
      return '等待中'
    case 'info':
      return '信息'
    default:
      return String(status)
  }
}

export function normalizeStatus(
  status: 'pending' | 'ok' | 'error' | 'cancelled',
): TimelineEventStatus {
  if (status === 'pending') return 'running'
  if (status === 'cancelled') return 'stopped'
  return status
}
