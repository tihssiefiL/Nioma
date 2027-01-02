import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectSessionStore } from './project-session-store'
import { SessionLog } from './session-log'
import { collectDiagnostics, extractErrorCode, formatDiagnostics } from './diagnostics'

let dir: string | null = null

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

function harness() {
  dir = mkdtempSync(join(tmpdir(), 'nioma-diag-'))
  const store = new ProjectSessionStore(join(dir, 'projects.json'))
  const root = join(dir, 'project')
  mkdirSync(root, { recursive: true })
  const project = store.createProject({ name: 'Demo', root })
  const log = new SessionLog(join(dir, 'sessions'))
  const session = store.createSession({
    projectId: project.id,
    title: '启动问题',
    channelId: 'ch-1',
    modelId: 'm-1',
  })
  return { store, log, session, project }
}

function collect(store: ProjectSessionStore, log: SessionLog) {
  return collectDiagnostics({
    appVersion: '0.1.0',
    platform: 'darwin',
    arch: 'arm64',
    electron: '45.0.0',
    node: '24.23.0',
    startedAt: 0,
    runtime: 'idle',
    channels: 2,
    schedules: { total: 3, enabled: 1 },
    sections: { store, log },
    now: () => 600_000,
  })
}

describe('diagnostics', () => {
  it('诊断摘要包含 Agent 自报内存与搜索索引数字（无内容）', () => {
    const h = harness()
    const report = collectDiagnostics({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'idle',
      channels: 2,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      resources: {
        backgroundJobsRunning: 1,
        backgroundJobsTotal: 2,
        shells: 1,
        agentMemory: {
          rss: 2 * 1024 * 1024,
          heapTotal: 1024 * 1024,
          heapUsed: 512 * 1024,
          external: 256 * 1024,
          arrayBuffers: 128 * 1024,
        },
      },
      searchIndex: {
        state: 'ready',
        indexedSessions: 3,
        staleSessions: 1,
        pendingJobs: 2,
        active: true,
        dbBytes: 4096,
        workerMemory: {
          heapUsed: 1024 * 1024,
          heapTotal: 2 * 1024 * 1024,
          external: 10,
          arrayBuffers: 0,
          rss: 3 * 1024 * 1024,
          sqlitePages: 12,
          sqlitePageSize: 4096,
        },
      },
      now: () => 600_000,
    })
    expect(report.searchIndex).toMatchObject({ state: 'ready', indexedSessions: 3, dbBytes: 4096 })
    expect(report.resources?.agentMemory?.rss).toBe(2 * 1024 * 1024)
    const text = formatDiagnostics(report)
    expect(text).toContain('Agent 自报内存')
    expect(text).toContain('搜索索引：ready')
    expect(text).toContain('待处理 2')
    expect(text).toContain('worker 堆 1.0 MiB')
    expect(text).toContain('SQLite 12 页 × 4.0 KiB')
  })

  it('诊断摘要包含执行记录纯数字统计', () => {
    const h = harness()
    const report = collectDiagnostics({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'idle',
      channels: 0,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      executionRecords: {
        indexedRecords: 4,
        cachedManifests: 1,
        blobs: 2,
        blobBytes: 2048,
        reconciled: false,
      },
      now: () => 600_000,
    })
    expect(report.executionRecords).toMatchObject({ indexedRecords: 4, reconciled: false })
    const text = formatDiagnostics(report)
    expect(text).toContain('执行记录：索引 4 条')
    expect(text).toContain('待首次查询触发')
  })

  it('诊断摘要包含启动阶段时间线（固定阶段名+数字）', () => {
    const h = harness()
    const report = collectDiagnostics({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'idle',
      channels: 0,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      startup: {
        points: [
          { phase: 'ready', ms: 0, rss: 100, heapUsed: 50, external: 10, arrayBuffers: 2 },
          { phase: 'window', ms: 1200.4, rss: 120 * 1024 * 1024, heapUsed: 1024 * 1024, external: 0, arrayBuffers: 0 },
        ],
      },
      now: () => 600_000,
    })
    expect(report.startup?.points).toHaveLength(2)
    const text = formatDiagnostics(report)
    expect(text).toContain('## 启动阶段')
    expect(text).toContain('- window: 1200 ms')
    expect(text).toContain('RSS 120.0 MiB')
  })

  it('诊断摘要包含渲染层缓存/DOM 纯数字统计', () => {
    const h = harness()
    const report = collectDiagnostics({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'idle',
      channels: 0,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      rendererStats: {
        chatCacheSize: 2,
        chatCacheWeight: 2048,
        highlightEntries: 3,
        heightCacheEntries: 50,
        heightCacheSessions: 1,
        domNodes: 3000,
        visibleMessages: 12,
        updatedAt: 1,
      },
      now: () => 600_000,
    })
    expect(report.rendererStats?.domNodes).toBe(3000)
    const text = formatDiagnostics(report)
    expect(text).toContain('渲染层缓存：会话缓存 2 个')
    expect(text).toContain('DOM 节点 3000')
  })

  it('诊断摘要包含 IPC 载荷计数且只导出通道名与数字', () => {
    const h = harness()
    const report = collectDiagnostics({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'idle',
      channels: 2,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      ipc: {
        channels: [
          { channel: 'session:history', count: 2, totalBytes: 2048, maxBytes: 1500, lastAt: 1 },
        ],
      },
      now: () => 600_000,
    })
    expect(report.ipc?.channels[0]?.channel).toBe('session:history')
    const text = formatDiagnostics(report)
    expect(text).toContain('IPC 载荷')
    expect(text).toContain('session:history')
    expect(text).toContain('2048 B')
  })

  it('extracts stable codes and ignores prose', () => {
    expect(extractErrorCode('TOOL_TIMEOUT: 工具调用超时，已中止（15s）')).toBe('TOOL_TIMEOUT')
    expect(extractErrorCode('模型回复了普通文字，没有错误码')).toBeUndefined()
    expect(extractErrorCode('vite: 构建失败')).toBeUndefined()
  })

  it('counts failures, orders codes by frequency and keeps the newest failures', () => {
    const h = harness()
    h.log.appendTurnStart(h.session.id, 't1', '跑测试')
    h.log.appendTurnEnd(h.session.id, {
      id: 't1',
      text: 'RUN_FAILED: 本轮运行失败（网关 502）',
      status: 'failed',
      changes: [],
    })
    h.log.appendTurnStart(h.session.id, 't2', '再跑一次')
    h.log.appendTurnEnd(h.session.id, {
      id: 't2',
      text: 'RUN_FAILED: 本轮运行失败（超时）',
      status: 'failed',
      changes: [],
    })
    h.log.appendTurnStart(h.session.id, 't3', '改个文件')
    h.log.appendTurnEnd(h.session.id, {
      id: 't3',
      text: 'TOOL_TIMEOUT: 工具调用超时',
      status: 'failed',
      changes: [],
    })

    const report = collect(h.store, h.log)

    expect(report.errorCodes.map((item) => `${item.code}:${item.count}`)).toEqual([
      'RUN_FAILED:2',
      'TOOL_TIMEOUT:1',
    ])
    expect(report.recentFailures).toHaveLength(3)
    expect(report.counts).toMatchObject({ sessions: 1, agentSessions: 1, chatSessions: 0, channels: 2 })
    expect(report.environment.uptimeMinutes).toBe(10)
  })

  it('ignores a session whose log cannot be read', () => {
    const h = harness()
    h.store.createSession({
      id: 'broken',
      projectId: h.project.id,
      title: '坏掉的会话',
      channelId: 'ch-1',
      modelId: 'm-1',
    })

    const report = collect(h.store, h.log)

    expect(report.counts.sessions).toBe(2)
    expect(report.recentFailures).toHaveLength(0)
  })

  it('formats a summary that carries no conversation content', () => {
    const h = harness()
    h.log.appendTurnStart(h.session.id, 't1', '这是我的私密提问')
    h.log.appendTurnEnd(h.session.id, {
      id: 't1',
      text: 'RUN_FAILED: 本轮运行失败（细节不宜外传）',
      status: 'failed',
      changes: [],
    })

    const text = formatDiagnostics(collect(h.store, h.log))

    expect(text).toContain('Nioma 诊断摘要')
    expect(text).toContain('`RUN_FAILED` × 1')
    // 摘要只含匿名编号，不含会话标题或提问原文。
    expect(text).toContain('· S-1')
    expect(text).not.toContain('启动问题')
    expect(text).not.toContain('私密提问')
    expect(text).not.toContain('细节不宜外传')
    expect(text).toContain('没有提示词、文件内容、命令参数或密钥')
  })
})

describe('diagnostics resources', () => {
  it('includes runtime counters when available and omits them when not', () => {
    const h = harness()
    const base = {
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'idle',
      channels: 1,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      now: () => 60_000,
    }

    const withResources = collectDiagnostics({
      ...base,
      resources: { backgroundJobsRunning: 1, backgroundJobsTotal: 2, shells: 1 },
    })
    expect(withResources.resources).toEqual({
      backgroundJobsRunning: 1,
      backgroundJobsTotal: 2,
      shells: 1,
    })
    expect(formatDiagnostics(withResources)).toContain('后台作业：运行中 1 / 共 2；持久 shell：1')

    const without = collectDiagnostics(base)
    expect(without.resources).toBeUndefined()
    // “不知道”不能写成 0。
    expect(formatDiagnostics(without)).not.toContain('后台作业：')
  })
})


describe('diagnostics active runs', () => {
  it('does not count a running session turn as interrupted', () => {
    const h = harness()
    h.log.appendTurnStart(h.session.id, 't-live', '正在执行的任务')
    // 运行中的日志只有 turn/start：传入活跃会话时应跳过，不能进入失败列表。
    const report = collectDiagnostics({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'running',
      channels: 1,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      activeSessionIds: [h.session.id],
      now: () => 60_000,
    })
    expect(report.recentFailures).toHaveLength(0)
    expect(formatDiagnostics(report)).not.toContain('已中断')

    // 启动对账时不再活跃：无 end 的轮次才归为中断。
    const afterCrash = collectDiagnostics({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      electron: '45.0.0',
      node: '24.23.0',
      startedAt: 0,
      runtime: 'idle',
      channels: 1,
      schedules: { total: 0, enabled: 0 },
      sections: { store: h.store, log: h.log },
      now: () => 60_000,
    })
    expect(afterCrash.recentFailures[0]?.status).toBe('interrupted')
  })
})
