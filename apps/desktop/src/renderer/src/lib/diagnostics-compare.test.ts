import { describe, expect, it } from 'vitest'
import type { DiagnosticsReport } from '@nioma/protocol'
import { compareDiagnosticsReports, compareStartupPoints } from './diagnostics-compare'

function report(overrides: Partial<DiagnosticsReport> = {}): DiagnosticsReport {
  return {
    generatedAt: 1,
    environment: { appVersion: '0.1.0', platform: 'darwin', arch: 'arm64', electron: '45', node: '24', uptimeMinutes: 1 },
    counts: { sessions: 3, agentSessions: 2, chatSessions: 1, runningSessions: 0, channels: 1, schedules: 0, enabledSchedules: 0 },
    runtime: 'idle',
    errorCodes: [],
    recentFailures: [],
    ...overrides,
  }
}

describe('diagnostics-compare（诊断快照版本对比）', () => {
  it('按阶段名对比耗时/RSS，缺失阶段只展示存在一侧', () => {
    const rows = compareStartupPoints(
      [
        { phase: 'ready', ms: 0, rss: 100, heapUsed: 10, external: 1, arrayBuffers: 0 },
        { phase: 'loaded', ms: 500, rss: 200, heapUsed: 20, external: 1, arrayBuffers: 0 },
      ],
      [
        { phase: 'ready', ms: 0, rss: 110, heapUsed: 10, external: 1, arrayBuffers: 0 },
        { phase: 'loaded', ms: 300, rss: 150, heapUsed: 15, external: 1, arrayBuffers: 0 },
        { phase: 'deferred', ms: 800, rss: 180, heapUsed: 15, external: 1, arrayBuffers: 0 },
      ],
    )
    expect(rows.find((r) => r.phase === 'loaded')).toEqual({
      phase: 'loaded',
      baselineMs: 500,
      baselineRss: 200,
      currentMs: 300,
      currentRss: 150,
      deltaMs: -200,
      deltaRss: -50,
    })
    expect(rows.find((r) => r.phase === 'deferred')).toEqual({
      phase: 'deferred',
      currentMs: 800,
      currentRss: 180,
    })
  })

  it('对比关键计数与资源指标，缺失字段跳过', () => {
    const baseline = report({
      searchIndex: { state: 'ready', indexedSessions: 3, staleSessions: 0, pendingJobs: 0, active: true, dbBytes: 1000 },
      rendererStats: {
        chatCacheSize: 1,
        chatCacheWeight: 200,
        highlightEntries: 0,
        heightCacheEntries: 0,
        heightCacheSessions: 0,
        domNodes: 100,
        visibleMessages: 1,
        updatedAt: 1,
      },
    })
    const current = report({
      counts: { ...baseline.counts, sessions: 5 },
      searchIndex: { state: 'ready', indexedSessions: 5, staleSessions: 0, pendingJobs: 0, active: true, dbBytes: 2500 },
    })
    const result = compareDiagnosticsReports(baseline, current)
    expect(result.metrics.find((m) => m.label === '会话数')).toEqual({ label: '会话数', baseline: 3, current: 5, delta: 2 })
    expect(result.metrics.find((m) => m.label === '索引库字节')).toEqual({
      label: '索引库字节',
      baseline: 1000,
      current: 2500,
      delta: 1500,
    })
    expect(result.metrics.find((m) => m.label === '渲染层 DOM 节点')).toEqual({
      label: '渲染层 DOM 节点',
      baseline: 100,
    })
  })
})
