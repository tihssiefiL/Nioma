import type { DiagnosticsRendererStats } from '@nioma/protocol'

/**
 * 渲染层上报的缓存/DOM 纯数字统计（D1）。
 *
 * 只接受固定字段的非负整数并做上限裁剪；不保存任何文本、标题或路径。
 * 单窗口应用只保留最近一次上报。
 */
let latest: DiagnosticsRendererStats | undefined

const FIELDS = [
  'chatCacheSize',
  'chatCacheWeight',
  'highlightEntries',
  'heightCacheEntries',
  'heightCacheSessions',
  'domNodes',
  'visibleMessages',
] as const

export function sanitizeRendererStats(raw: unknown): Omit<DiagnosticsRendererStats, 'updatedAt'> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const clean = {} as Omit<DiagnosticsRendererStats, 'updatedAt'>
  for (const field of FIELDS) {
    const value = record[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
    clean[field] = Math.min(1_000_000_000_000, Math.floor(value))
  }
  return clean
}

export function recordRendererStats(raw: unknown, now: () => number = Date.now): boolean {
  const clean = sanitizeRendererStats(raw)
  if (!clean) return false
  latest = { ...clean, updatedAt: now() }
  return true
}

export function getRendererStats(): DiagnosticsRendererStats | undefined {
  return latest ? { ...latest } : undefined
}

export function resetRendererStats(): void {
  latest = undefined
}
