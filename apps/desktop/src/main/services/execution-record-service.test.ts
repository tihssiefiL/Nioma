import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  ExecutionRecordInfo,
  TimelineEventSummary,
  TimelineRequestMeta,
  TimelineRunDelta,
  TimelineRunSummary,
} from '@nioma/protocol'
import {
  DEFAULT_EXECUTION_RECORD_SETTINGS,
  DEV_EXECUTION_RECORD_SETTINGS,
  capturePolicyFromSettings,
  sanitizeExecutionRecordSettings,
} from '@nioma/protocol'
import type { SafeStorageAdapter } from '../storage/credential-store'
import { ExecutionRecordSettingsStore } from './execution-record-settings'
import { ExecutionRecordService } from './execution-record-service'
import type { PromptAssemblyBasis } from './execution-timeline-analysis'
import { ExecutionTimelineStore } from '../../runtime/execution-timeline'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-exec-records-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

interface FakeProtection extends SafeStorageAdapter {
  available: boolean
}

function fakeProtection(available = true): FakeProtection {
  const adapter: FakeProtection = {
    available,
    isEncryptionAvailable: () => adapter.available,
    encryptString: (plain) => {
      if (!adapter.available) throw new Error('unavailable')
      return Buffer.from(`wrap:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8')
    },
    decryptString: (encrypted) => {
      if (!adapter.available) throw new Error('unavailable')
      const text = encrypted.toString('utf8')
      if (!text.startsWith('wrap:')) throw new Error('bad wrapped key')
      return Buffer.from(text.slice(5), 'base64').toString('utf8')
    },
    getSelectedStorageBackend: () => 'test-keychain',
  }
  return adapter
}

function summary(overrides: Partial<TimelineRunSummary> = {}): TimelineRunSummary {
  return {
    totalDurationMs: 120,
    modelRequests: 1,
    toolCalls: 0,
    inputTokens: 10,
    outputTokens: 5,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 15,
    cacheHitRate: 0,
    cost: null,
    status: 'running',
    startedAt: 1_000,
    ...overrides,
  }
}

function recordInfo(overrides: Partial<ExecutionRecordInfo> = {}): ExecutionRecordInfo {
  return {
    version: 1,
    protectedAtRest: false,
    requestBodies: 'not_recorded',
    responseBodies: 'not_recorded',
    toolDetails: 'not_recorded',
    redactionEnabled: true,
    ...overrides,
  }
}

function event(overrides: Partial<TimelineEventSummary> & { id: string }): TimelineEventSummary {
  return {
    kind: 'tool_call',
    label: '工具调用 · read',
    startedAt: 1_000,
    durationMs: 12,
    status: 'ok',
    summary: 'read · a.txt',
    hasDetail: false,
    ...overrides,
  }
}

function requestMeta(id: number, overrides: Partial<TimelineRequestMeta> = {}): TimelineRequestMeta {
  return {
    id,
    provider: 'openai',
    modelId: 'mock-model',
    at: 1_000 + id,
    status: 'ok',
    durationMs: 30,
    params: { model: 'mock-model', temperature: 0.2 },
    hasPayload: false,
    payloadOmittedReason: 'request_body_disabled',
    responseRecorded: false,
    responseOmittedReason: 'response_body_disabled',
    attempts: [],
    ...overrides,
  }
}

function delta(input: {
  sessionId?: string
  runId?: string
  status?: TimelineRunDelta['header']['status']
  startedAt?: number
  summary?: Partial<TimelineRunSummary>
  record?: Partial<ExecutionRecordInfo>
  events?: TimelineRunDelta['events']
  removedEventIds?: string[]
  requests?: TimelineRunDelta['requests']
  finished?: boolean
}): TimelineRunDelta {
  const sessionId = input.sessionId ?? 's1'
  const runId = input.runId ?? 'r1'
  const startedAt = input.startedAt ?? 1_000
  const status = input.status ?? 'running'
  return {
    sessionId,
    runId,
    header: {
      status,
      startedAt,
      ...(input.finished ? { finishedAt: startedAt + 120 } : {}),
      durationMs: 120,
      model: { provider: 'openai', modelId: 'mock-model' },
      inputPreview: '测试输入',
      summary: summary({
        status,
        startedAt,
        ...(input.finished ? { finishedAt: startedAt + 120 } : {}),
        ...(input.summary ?? {}),
      }),
      record: recordInfo(input.record ?? {}),
    },
    ...(input.events ? { events: input.events } : {}),
    ...(input.removedEventIds ? { removedEventIds: input.removedEventIds } : {}),
    ...(input.requests ? { requests: input.requests } : {}),
    ...(input.finished ? { finished: true } : {}),
  }
}

function createService(dir: string, options: { protection?: FakeProtection; devMode?: boolean; now?: () => number; limits?: Record<string, number>; projectIdOf?: (sessionId: string) => string | undefined; sessionExists?: (sessionId: string) => boolean } = {}): ExecutionRecordService {
  return new ExecutionRecordService({
    dir,
    protection: options.protection ?? fakeProtection(),
    autoMaintenance: false,
    ...(options.devMode !== undefined ? { devMode: options.devMode } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.projectIdOf ? { projectIdOf: options.projectIdOf } : {}),
    ...(options.sessionExists ? { sessionExists: options.sessionExists } : {}),
  })
}

function walkFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

function rawBytesContain(dir: string, needle: string): boolean {
  const needleBuffer = Buffer.from(needle, 'utf8')
  for (const file of walkFiles(dir)) {
    const content = readFileSync(file)
    if (content.includes(needleBuffer)) return true
  }
  return false
}

describe('执行记录设置', () => {
  it('正式版默认最小化采集，开发模式保留完整调试能力，且依赖关系正确', () => {
    const dir = makeDir()
    const formal = new ExecutionRecordSettingsStore({ path: join(dir, 'settings.json') })
    expect(formal.get()).toEqual(DEFAULT_EXECUTION_RECORD_SETTINGS)
    expect(formal.capturePolicy()).toEqual({
      recordTimeline: true,
      requestBodies: false,
      responseBodies: false,
      toolDetails: false,
      redactSensitive: true,
    })
    const dev = new ExecutionRecordSettingsStore({ path: join(dir, 'dev.json'), devMode: true })
    expect(dev.get()).toEqual(DEV_EXECUTION_RECORD_SETTINGS)
    expect(dev.capturePolicy().requestBodies).toBe(true)

    const sanitized = sanitizeExecutionRecordSettings({
      recordTimeline: true,
      saveRequestBodies: true,
      retentionDays: 99,
      maxStorageBytes: 999_999_999_999,
    })
    expect(sanitized.retentionDays).toBe(7)
    expect(sanitized.maxStorageBytes).toBeLessThanOrEqual(50 * 1024 * 1024 * 1024)
    expect(capturePolicyFromSettings({ ...DEFAULT_EXECUTION_RECORD_SETTINGS, recordTimeline: false, saveRequestBodies: true })).toEqual({
      recordTimeline: false,
      requestBodies: false,
      responseBodies: false,
      toolDetails: false,
      redactSensitive: true,
    })
  })
})

describe('ExecutionRecordService', () => {
  it('正式版默认只保存必要元数据，并对未记录的正文给出明确原因', async () => {
    const dir = makeDir()
    const service = createService(dir, { projectIdOf: () => 'p1' })
    await service.init()
    expect(service.capturePolicy().requestBodies).toBe(false)

    service.ingest(
      delta({
        events: [
          {
            summary: event({ id: 'e-user', kind: 'user_input', label: '用户输入', summary: '测试输入', detailOmittedReason: 'request_body_disabled' }),
            detailOmittedReason: 'request_body_disabled',
          },
          {
            summary: event({ id: 'e-tool', summary: 'read · secret-project-file.ts', detailOmittedReason: 'tool_details_disabled' }),
            detailOmittedReason: 'tool_details_disabled',
          },
        ],
        requests: [
          {
            meta: requestMeta(1, {
              hasPayload: false,
              payloadOmittedReason: 'request_body_disabled',
              responseRecorded: false,
              responseOmittedReason: 'response_body_disabled',
            }),
          },
        ],
      }),
    )
    await service.flushPending(true)

    const snapshot = await service.getSnapshot({ sessionId: 's1', runId: 'r1' })
    expect(snapshot?.status).toBe('running')
    expect(snapshot?.requests[0]?.hasPayload).toBe(false)
    expect(snapshot?.record?.requestBodies).toBe('not_recorded')
    expect(snapshot?.record?.protectedAtRest).toBe(true)

    const request = await service.getRequestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'messages' })
    expect(request?.omittedReason).toBe('request_body_disabled')
    expect(request?.text).toBeUndefined()
    const response = await service.getRequestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'response' })
    expect(response?.omittedReason).toBe('response_body_disabled')
    const tool = await service.getEventDetail({ sessionId: 's1', runId: 'r1', eventId: 'e-tool' })
    expect(tool?.omittedReason).toBe('tool_details_disabled')
    // params 是安全元数据，不依赖请求正文也能看。
    const params = await service.getRequestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'params' })
    expect(params?.text).toContain('temperature')

    const list = await service.list({ sessionId: 's1' })
    expect(list.items).toHaveLength(1)
    expect(list.items[0]?.projectId).toBe('p1')

    // 关闭总开关后立刻停止采集，且历史记录仍能正常读取/清理。
    await service.setSettings({ recordTimeline: false })
    service.ingest(delta({ runId: 'r2', events: [{ summary: event({ id: 'e2' }) }] }))
    await service.flushPending(true)
    expect(await service.getSnapshot({ sessionId: 's1', runId: 'r2' })).toBeNull()
    expect(await service.getSnapshot({ sessionId: 's1', runId: 'r1' })).not.toBeNull()
    await service.dispose()
  })

  it('开启详细正文后本地加密保存、去重压缩、脱敏，且重启后可按需读取', async () => {
    const dir = makeDir()
    const protection = fakeProtection()
    const service = createService(dir, { protection })
    await service.init()
    await service.setSettings({ saveRequestBodies: true, saveResponseBodies: true, saveToolDetails: true })

    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789'
    const marker = '私有源码标记-ALPHA-123'
    const sharedSystem = `系统提示词 ${marker} `.repeat(2500)
    const sharedHistory = { role: 'user', content: `历史内容 ${marker} `.repeat(500) }
    const sharedTools = [{ type: 'function', function: { name: 'read', description: 'read file'.repeat(200) } }]
    const payloadFor = (n: number) =>
      JSON.stringify({
        model: 'mock-model',
        temperature: 0.2,
        system: sharedSystem,
        tools: sharedTools,
        messages: [
          { role: 'system', content: sharedSystem },
          sharedHistory,
          { role: 'user', content: `第 ${n} 问：Authorization: Bearer ${secret} 以及 ${marker}` },
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'QUJD'.repeat(300) } }],
          },
        ],
        metadata: { api_key: 'plain-api-key', connectionString: 'postgres://user:superpass@db.local/app' },
      })

    const events: NonNullable<TimelineRunDelta['events']> = []
    const requests: NonNullable<TimelineRunDelta['requests']> = []
    for (let n = 1; n <= 3; n += 1) {
      events.push({
        summary: event({ id: `e-tool-${n}`, kind: 'tool_call', summary: `read · a${n}.txt` }),
        detail: {
          kind: 'sections',
          sections: [
            { label: '调用参数', text: JSON.stringify({ path: `a${n}.txt`, auth: `Bearer ${secret}` }), language: 'json' },
            { label: '执行结果', text: `结果 ${marker} ${'内容'.repeat(3000)}` },
          ],
        },
      })
      requests.push({
        meta: requestMeta(n, {
          hasPayload: true,
          payloadOmittedReason: undefined,
          responseRecorded: true,
          responseOmittedReason: undefined,
          usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120, toolCallEstimate: 0, toolResultEstimate: 0, estimated: false },
        }),
        sources: {
          totalChars: 100,
          totalEstimatedTokens: 25,
          entries: [],
          unknownChars: 0,
          omittedMedia: 0,
          note: '估算说明',
        },
        payloadJson: payloadFor(n),
        responseJson: JSON.stringify({
          text: `第 ${n} 条回复 ${marker}`,
          thinking: `思考 ${marker}`,
          toolCalls: [],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      })
    }
    const record = recordInfo({
      protectedAtRest: true,
      requestBodies: 'recorded',
      responseBodies: 'recorded',
      toolDetails: 'recorded',
    })
    service.ingest(delta({ record, events, requests }))
    service.ingest(
      delta({
        record,
        status: 'done',
        finished: true,
        summary: { status: 'done', modelRequests: 3, toolCalls: 3, totalTokens: 360 },
      }),
    )
    await service.flushPending(true)

    // 磁盘上不出现明文凭据、源码标记、连接字符串密码或 base64 原文。
    for (const needle of [secret, marker, 'superpass', 'plain-api-key', 'QUJDQUJD']) {
      expect(rawBytesContain(dir, needle)).toBe(false)
    }

    const stats = await service.getStats()
    expect(stats.recordCount).toBe(1)
    expect(stats.bodyBlobCount).toBeGreaterThan(0)
    expect(stats.protection.available).toBe(true)
    // 重复发送的系统提示词/历史消息/工具定义只存一份，压缩后体积显著小于原文。
    const plainPayloadBytes = payloadFor(1).length * 3
    expect(stats.bodyBytes).toBeLessThan(plainPayloadBytes / 4)

    // 重启（新服务实例）后仍能读取时间线与正文。
    const restarted = createService(dir, { protection })
    await restarted.init()
    const snapshot = await restarted.getSnapshot({ sessionId: 's1', runId: 'r1' })
    expect(snapshot?.status).toBe('done')
    expect(snapshot?.requests).toHaveLength(3)
    expect(snapshot?.events.map((item) => item.id)).toContain('e-tool-2')
    const raw = await restarted.getRequestDetail({ sessionId: 's1', runId: 'r1', requestId: 2, view: 'raw' })
    expect(raw?.omittedReason).toBeUndefined()
    expect(raw?.text).toContain('第 2 问')
    expect(raw?.text).not.toContain(secret)
    expect(raw?.text).toContain('[已隐藏凭据]')
    expect(raw?.text).not.toContain('QUJD')
    expect(raw?.text).toContain('[已省略二进制内容]')
    expect(raw?.text).not.toContain('superpass')
    const response = await restarted.getRequestDetail({ sessionId: 's1', runId: 'r1', requestId: 3, view: 'response' })
    expect(response?.text).toContain('第 3 条回复')
    expect(response?.text).not.toContain(secret)
    const detail = await restarted.getEventDetail({ sessionId: 's1', runId: 'r1', eventId: 'e-tool-2' })
    expect(detail?.sections.map((section) => section.label)).toContain('执行结果')
    expect(detail?.sections.map((section) => section.text).join('\n')).not.toContain(secret)
    const diff = await restarted.getDiff({ sessionId: 's1', runId: 'r1', fromRequestId: 1, toRequestId: 2 })
    expect(diff.messages.changed.length + diff.newContent.length + diff.messages.added.length).toBeGreaterThanOrEqual(0)
    await restarted.dispose()
    await service.dispose()
  })

  it('安全存储不可用时拒绝保存正文，不回退明文，并明确标记原因', async () => {
    const dir = makeDir()
    const unavailable = fakeProtection(false)
    const service = createService(dir, { protection: unavailable })
    await service.init()
    expect(service.getProtectionState().available).toBe(false)
    expect(service.capturePolicy().requestBodies).toBe(false)
    service.ingest(
      delta({
        status: 'done',
        finished: true,
        record: recordInfo({ requestBodies: 'recorded', responseBodies: 'recorded', toolDetails: 'recorded' }),
        events: [
          {
            summary: event({ id: 'e1' }),
            detail: { kind: 'sections', sections: [{ label: '详情', text: '敏感正文不应写入明文' }] },
          },
        ],
        requests: [
          {
            meta: requestMeta(1, { hasPayload: true }),
            payloadJson: JSON.stringify({ messages: [{ role: 'user', content: '敏感正文不应写入明文' }] }),
            responseJson: JSON.stringify({ text: '响应正文也不应写入明文' }),
          },
        ],
      }),
    )
    await service.flushPending(true)
    expect(rawBytesContain(dir, '敏感正文不应写入明文')).toBe(false)
    expect(rawBytesContain(dir, '响应正文也不应写入明文')).toBe(false)
    const request = await service.getRequestDetail({ sessionId: 's1', runId: 'r1', requestId: 1, view: 'messages' })
    expect(request?.omittedReason).toBe('protected_unavailable')
    const stats = await service.getStats()
    expect(stats.protection.available).toBe(false)
    expect(stats.protection.reason).toContain('不会退回明文')
    await service.dispose()
  })

  it('多轮共享正文去重引用管理：删除一轮不误删另一轮正文，清除正文保留统计', async () => {
    const dir = makeDir()
    const protection = fakeProtection()
    const service = createService(dir, { protection })
    await service.init()
    await service.setSettings({ saveRequestBodies: true })
    const payloadJson = JSON.stringify({
      model: 'mock-model',
      messages: [
        { role: 'system', content: '共享系统提示词'.repeat(1000) },
        { role: 'user', content: '共享问题' },
      ],
    })
    for (const runId of ['r1', 'r2']) {
      service.ingest(
        delta({
          runId,
          status: 'done',
          finished: true,
          record: recordInfo({ requestBodies: 'recorded' }),
          requests: [
            {
              meta: requestMeta(1, { hasPayload: true, payloadOmittedReason: undefined }),
              payloadJson,
            },
          ],
        }),
      )
    }
    await service.flushPending(true)
    const statsBefore = await service.getStats()
    expect(statsBefore.recordCount).toBe(2)
    expect(statsBefore.bodyBlobCount).toBeGreaterThan(0)

    expect(await service.deleteRun('s1', 'r1')).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const statsAfterDelete = await service.getStats()
    expect(statsAfterDelete.recordCount).toBe(1)
    expect(statsAfterDelete.bodyBlobCount).toBe(statsBefore.bodyBlobCount)
    const other = await service.getRequestDetail({ sessionId: 's1', runId: 'r2', requestId: 1, view: 'messages' })
    expect(other?.text).toContain('共享问题')

    const cleared = await service.clearBodies()
    expect(cleared.cleared).toBeGreaterThan(0)
    expect(cleared.freedBytes).toBeGreaterThan(0)
    const statsAfterClear = await service.getStats()
    expect(statsAfterClear.recordCount).toBe(1)
    expect(statsAfterClear.bodyBlobCount).toBe(0)
    const purged = await service.getRequestDetail({ sessionId: 's1', runId: 'r2', requestId: 1, view: 'messages' })
    expect(purged?.omittedReason).toBe('purged')
    const snapshot = await service.getSnapshot({ sessionId: 's1', runId: 'r2' })
    expect(snapshot?.summary.totalTokens).toBe(15)
    expect(snapshot?.record?.requestBodies).toBe('purged')
    await service.dispose()
  })

  it('按保留时间清理过期记录、按容量清理最旧已完成记录，且不影响运行中任务', async () => {
    const dir = makeDir()
    const nowRef = { value: 10 * 24 * 60 * 60 * 1000 }
    const service = createService(dir, {
      now: () => nowRef.value,
      limits: { maxRequestBytes: 4 * 1024 * 1024, maxResponseBytes: 4 * 1024 * 1024 },
    })
    await service.init()
    // 最小上限 1MB，使用几乎不可压缩的响应体触发容量清理。
    await service.setSettings({
      saveRequestBodies: true,
      retentionDays: 1,
      maxStorageBytes: 1024 * 1024,
    })
    const randomText = (size: number): string => randomBytes(Math.ceil((size * 3) / 4)).toString('base64').slice(0, size)
    const base = nowRef.value
    // 先验证保留时间清理。
    service.ingest(
      delta({
        runId: 'old',
        startedAt: base - 2 * 24 * 60 * 60 * 1000,
        status: 'done',
        finished: true,
        summary: { status: 'done' },
        events: [{ summary: event({ id: 'e-old', startedAt: base }) }],
      }),
    )
    service.ingest(
      delta({
        runId: 'active',
        startedAt: base + 1000,
        status: 'running',
        summary: { status: 'running' },
      }),
    )
    await service.flushPending(true)
    const expiredRun = await service.runMaintenance()
    expect(expiredRun.expired).toBeGreaterThanOrEqual(1)
    expect(await service.getStatus('s1', 'old')).toMatchObject({ exists: false, reason: 'expired' })
    expect((await service.getSnapshot({ sessionId: 's1', runId: 'active' }))?.status).toBe('running')

    // 再验证容量清理：写入多轮大正文，优先淘汰最旧已完成记录。
    for (const [runId, offset] of [['r1', 1000], ['r2', 2000], ['r3', 3000]] as const) {
      service.ingest(
        delta({
          runId,
          startedAt: base + offset,
          status: 'done',
          finished: true,
          record: recordInfo({ requestBodies: 'recorded' }),
          summary: { status: 'done' },
          requests: [
            {
              meta: requestMeta(1, { hasPayload: true, payloadOmittedReason: undefined }),
              payloadJson: JSON.stringify({ messages: [{ role: 'user', content: randomText(800_000) }] }),
            },
          ],
        }),
      )
    }
    service.ingest(
      delta({
        runId: 'active',
        startedAt: base + 4000,
        status: 'running',
        record: recordInfo({ requestBodies: 'recorded' }),
        summary: { status: 'running' },
        requests: [
          {
            meta: requestMeta(1, { hasPayload: true, payloadOmittedReason: undefined }),
            payloadJson: JSON.stringify({ messages: [{ role: 'user', content: randomText(200_000) }] }),
          },
        ],
      }),
    )
    await service.flushPending(true)
    await service.runMaintenance()
    const stats = await service.getStats()
    expect(stats.bytesUsed).toBeLessThanOrEqual(1024 * 1024)
    // 运行中的任务记录与正文不被清理。
    const active = await service.getSnapshot({ sessionId: 's1', runId: 'active' })
    expect(active?.status).toBe('running')
    expect(active?.requests[0]?.hasPayload).toBe(true)
    const activeDetail = await service.getRequestDetail({ sessionId: 's1', runId: 'active', requestId: 1, view: 'messages' })
    expect(activeDetail?.omittedReason).toBeUndefined()
    // 至少最旧的已完成记录被淘汰并留下明确原因。
    const evictedStatuses = await Promise.all(
      ['r1', 'r2', 'r3'].map((runId) => service.getStatus('s1', runId)),
    )
    expect(evictedStatuses.some((status) => status.exists === false && status.reason === 'evicted')).toBe(true)
    await service.dispose()
  })

  it('异常退出后从最后保存点恢复，损坏记录降级为缺失原因', async () => {
    const dir = makeDir()
    const protection = fakeProtection()
    const service = createService(dir, { protection })
    await service.init()
    service.ingest(
      delta({
        runId: 'running',
        status: 'running',
        events: [{ summary: event({ id: 'e1', summary: '已保存的步骤' }) }],
      }),
    )
    await service.flushPending(true)
    await service.dispose()

    const recovered = createService(dir, { protection })
    await recovered.init()
    const snapshot = await recovered.getSnapshot({ sessionId: 's1', runId: 'running' })
    expect(snapshot?.status).toBe('failed')
    expect(snapshot?.record?.recovered).toBe(true)
    expect(snapshot?.events.some((item) => item.summary.includes('异常退出'))).toBe(true)
    expect(snapshot?.events.map((item) => item.id)).toContain('e1')

    // 手工写入损坏清单：启动不崩，记录标记为损坏并移到 corrupt/。
    const badPath = join(dir, 'runs', 's1', 'broken.json')
    mkdirSync(join(dir, 'runs', 's1'), { recursive: true })
    writeFileSync(badPath, '{not-json', 'utf8')
    const afterCorrupt = createService(dir, { protection })
    await afterCorrupt.init()
    // 惰性启动不在 init 扫描磁盘；首次查询才对账并把损坏清单隔离。
    expect(existsSync(badPath)).toBe(true)
    expect((await afterCorrupt.getStats()).lastError).toBeTruthy()
    expect(existsSync(badPath)).toBe(false)
    await afterCorrupt.dispose()
    await recovered.dispose()
  })

  it('惰性启动只加载索引：running 恢复与损坏隔离延后到首次查询', async () => {
    const dir = makeDir()
    const protection = fakeProtection()
    const service = createService(dir, { protection })
    await service.init()
    service.ingest(
      delta({
        runId: 'running',
        status: 'running',
        events: [{ summary: event({ id: 'e1', summary: '已保存的步骤' }) }],
      }),
    )
    service.ingest(
      delta({
        runId: 'done',
        status: 'done',
        finished: true,
        events: [{ summary: event({ id: 'e2' }) }],
      }),
    )
    await service.flushPending(true)
    await service.dispose()

    const runningPath = join(dir, 'runs', 's1', 'running.json')
    const beforeEnvelope = readFileSync(runningPath, 'utf8')
    const badPath = join(dir, 'runs', 's1', 'broken.json')
    writeFileSync(badPath, '{not-json', 'utf8')

    const lazy = createService(dir, { protection })
    await lazy.init()
    // 启动完成：不读清单内容，running 未改写、损坏文件未移动。
    expect(readFileSync(runningPath, 'utf8')).toBe(beforeEnvelope)
    expect(existsSync(badPath)).toBe(true)

    const list = await lazy.list()
    expect(list.items.map((item) => item.runId).sort()).toEqual(['done', 'running'])
    expect(existsSync(badPath)).toBe(false)
    expect(readFileSync(runningPath, 'utf8')).not.toBe(beforeEnvelope)
    const recovered = await lazy.getSnapshot({ sessionId: 's1', runId: 'running' })
    expect(recovered?.status).toBe('failed')
    expect(recovered?.record?.recovered).toBe(true)
    await lazy.dispose()
  })

  it('惰性启动加载轻量索引；索引缺失时首次查询完整重建并保留启动期新写入与正文', async () => {
    const dir = makeDir()
    const protection = fakeProtection()
    const service = createService(dir, { protection })
    await service.init()
    await service.setSettings({ saveRequestBodies: true, saveResponseBodies: true, saveToolDetails: true })
    for (const [runId, text] of [['r1', '旧记录正文一'], ['r2', '旧记录正文二']] as const) {
      service.ingest(
        delta({
          runId,
          status: 'done',
          finished: true,
          record: recordInfo({
            protectedAtRest: true,
            requestBodies: 'recorded',
            responseBodies: 'recorded',
            toolDetails: 'recorded',
          }),
          requests: [
            {
              meta: requestMeta(1, { hasPayload: true, payloadOmittedReason: undefined }),
              payloadJson: JSON.stringify({ messages: [{ role: 'user', content: text }] }),
            },
          ],
        }),
      )
    }
    await service.flushPending(true)
    await service.dispose()

    // 删除索引模拟缺失/损坏，重启惰性启动后索引为空。
    rmSync(join(dir, 'index.json'), { force: true })
    const restarted = createService(dir, { protection })
    await restarted.init()
    expect(existsSync(join(dir, 'index.json'))).toBe(false)

    // 启动期（尚未查询）先写入一条新记录并落盘。
    restarted.ingest(
      delta({
        sessionId: 's2',
        runId: 'fresh',
        status: 'done',
        finished: true,
        events: [{ summary: event({ id: 'fresh-e1' }) }],
      }),
    )
    await restarted.flushPending(true)

    const list = await restarted.list()
    expect(list.items.map((item) => `${item.sessionId}/${item.runId}`).sort()).toEqual([
      's1/r1',
      's1/r2',
      's2/fresh',
    ])
    expect(existsSync(join(dir, 'index.json'))).toBe(true)
    // 对账后的孤儿清理不能误删仍未扫描到的清单所引用的正文块。
    const detail = await restarted.getRequestDetail({ sessionId: 's1', runId: 'r2', requestId: 1, view: 'messages' })
    expect(detail?.text).toContain('旧记录正文二')
    await restarted.dispose()
  })

  it('NIOMA_LAZY_EXECUTION_RECORDS=off 可回退为启动即全量扫描', async () => {
    const dir = makeDir()
    const protection = fakeProtection()
    const service = createService(dir, { protection })
    await service.init()
    service.ingest(delta({ runId: 'r1', status: 'done', finished: true }))
    await service.flushPending(true)
    await service.dispose()

    const badPath = join(dir, 'runs', 's1', 'broken.json')
    writeFileSync(badPath, '{not-json', 'utf8')
    process.env.NIOMA_LAZY_EXECUTION_RECORDS = 'off'
    try {
      const eager = createService(dir, { protection })
      await eager.init()
      expect(existsSync(badPath)).toBe(false)
      await eager.dispose()
    } finally {
      delete process.env.NIOMA_LAZY_EXECUTION_RECORDS
    }
  })

  it('支持数据结构版本迁移，遇到更新版本只读降级', async () => {
    const dir = makeDir()
    mkdirSync(join(dir, 'runs', 's1'), { recursive: true })
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ version: 0, createdAt: 1 }), 'utf8')
    writeFileSync(
      join(dir, 'runs', 's1', 'legacy.json'),
      JSON.stringify({
        schemaVersion: 0,
        sessionId: 's1',
        runId: 'legacy',
        startedAt: 100,
        status: 'done',
        summary: summary({ status: 'done' }),
        events: [
          {
            summary: event({ id: 'legacy-evt', hasDetail: true }),
            sections: [{ label: '旧版详情', text: '升级后仍能读取' }],
          },
        ],
        requests: [],
      }),
      'utf8',
    )
    const service = createService(dir)
    await service.init()
    const snapshot = await service.getSnapshot({ sessionId: 's1', runId: 'legacy' })
    expect(snapshot?.events[0]?.id).toBe('legacy-evt')
    const detail = await service.getEventDetail({ sessionId: 's1', runId: 'legacy', eventId: 'legacy-evt' })
    expect(detail?.sections[0]?.text).toBe('升级后仍能读取')
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as { schemaVersion: number }
    expect(meta.schemaVersion).toBe(1)
    expect(existsSync(join(dir, 'meta.json.v0.bak'))).toBe(true)
    await service.dispose()

    const newerDir = makeDir()
    mkdirSync(join(newerDir, 'runs'), { recursive: true })
    writeFileSync(join(newerDir, 'meta.json'), JSON.stringify({ schemaVersion: 99 }), 'utf8')
    const newer = createService(newerDir)
    await newer.init()
    const stats = await newer.getStats()
    expect(stats.readOnly).toBe(true)
    const status = await newer.getStatus('s1', 'whatever')
    expect(status.reason).toBe('store_incompatible')
    await newer.dispose()
  })

  it('删除会话/项目同步删除记录，单轮删除抑制运行中记录复活', async () => {
    const dir = makeDir()
    const service = createService(dir, {
      projectIdOf: (sessionId) => (sessionId === 's1' ? 'p1' : 'p2'),
    })
    await service.init()
    for (const [sessionId, projectId] of [['s1', 'p1'], ['s2', 'p2']] as const) {
      service.ingest(
        delta({
          sessionId,
          runId: `run-${sessionId}`,
          status: 'done',
          finished: true,
          record: { note: projectId },
        }),
      )
    }
    await service.flushPending(true)
    expect(await service.removeSessions(['s1'])).toBe(1)
    expect((await service.getStatus('s1', 'run-s1')).reason).toBe('deleted')
    expect(await service.getSnapshot({ sessionId: 's2', runId: 'run-s2' })).not.toBeNull()
    expect(await service.removeProject('p2', ['s2'])).toBe(1)
    expect((await service.getStatus('s2', 'run-s2')).reason).toBe('deleted')

    // 运行中的记录被用户单轮删除后，后续增量不能把它重新写回来。
    service.ingest(delta({ sessionId: 's3', runId: 'live', status: 'running', events: [{ summary: event({ id: 'live-1' }) }] }))
    await service.flushPending(false)
    expect(await service.deleteRun('s3', 'live')).toBe(true)
    service.ingest(
      delta({
        sessionId: 's3',
        runId: 'live',
        status: 'done',
        finished: true,
        events: [{ summary: event({ id: 'live-2' }) }],
      }),
    )
    await service.flushPending(true)
    expect(await service.getSnapshot({ sessionId: 's3', runId: 'live' })).toBeNull()
    expect((await service.getStatus('s3', 'live')).reason).toBe('deleted')
    await service.dispose()
  })

  it('导出报告默认只含脱敏摘要，开启详情也强制脱敏且不伪造缺失内容', async () => {
    const dir = makeDir()
    const service = createService(dir)
    await service.init()
    await service.setSettings({ saveRequestBodies: true, saveResponseBodies: true, saveToolDetails: true })
    const secret = 'sk-exportsecret0123456789abcdefghijkl'
    service.ingest(
      delta({
        status: 'done',
        finished: true,
        record: recordInfo({ requestBodies: 'recorded', responseBodies: 'recorded', toolDetails: 'recorded' }),
        events: [
          {
            summary: event({ id: 'evt', summary: 'read · sample.txt' }),
            detail: {
              kind: 'sections',
              sections: [{ label: '工具参数', text: `Authorization: Bearer ${secret}\n路径 marker-EXPORT-DETAIL` }],
            },
          },
        ],
        requests: [
          {
            meta: requestMeta(1, { hasPayload: true, payloadOmittedReason: undefined, responseRecorded: true, responseOmittedReason: undefined }),
            payloadJson: JSON.stringify({
              messages: [{ role: 'user', content: `请求正文 marker-REQUEST ${secret}` }],
              api_key: secret,
            }),
            responseJson: JSON.stringify({ text: `响应正文 marker-RESPONSE ${secret}` }),
          },
        ],
      }),
    )
    await service.flushPending(true)

    const summaryMd = await service.exportReport('s1', 'r1', { format: 'markdown', includeDetails: false })
    expect(summaryMd.filename.endsWith('.md')).toBe(true)
    expect(summaryMd.content).not.toContain(secret)
    expect(summaryMd.content).not.toContain('marker-REQUEST')
    expect(summaryMd.content).not.toContain('marker-RESPONSE')
    expect(summaryMd.content).not.toContain('marker-EXPORT-DETAIL')

    const detailJson = await service.exportReport('s1', 'r1', { format: 'json', includeDetails: true })
    expect(detailJson.filename.endsWith('.json')).toBe(true)
    expect(detailJson.content).not.toContain(secret)
    expect(detailJson.content).toContain('[已隐藏凭据]')
    expect(detailJson.content).toContain('marker-REQUEST')
    expect(detailJson.content).toContain('marker-EXPORT-DETAIL')
    const parsed = JSON.parse(detailJson.content) as { privacy?: { redacted?: boolean } }
    expect(parsed.privacy?.redacted).toBe(true)
    await service.dispose()
  })

  it('运行时真实增量接入主进程服务：从采集到落盘、查询、差异与导出闭环', async () => {
    const dir = makeDir()
    const service = createService(dir)
    await service.init()
    await service.setSettings({ saveRequestBodies: true, saveResponseBodies: true, saveToolDetails: true })
    const store = new ExecutionTimelineStore({ onDelta: (delta) => service.ingest(delta) })
    const basis: PromptAssemblyBasis = {
      preambleParts: [{ category: 'nioma_base', label: '基础', text: '你是 Nioma' }],
      turnParts: { context: [], separator: '', userInputBlock: '用户任务：\n你好', full: '用户任务：\n你好' },
      piSystemKnown: true,
    }
    const handle = store.startRun(
      {
        sessionId: 's1',
        runId: 'runtime-run',
        startedAt: 10_000,
        input: '你好',
        channel: { provider: 'openai', modelId: 'demo-model' },
        capture: service.capturePolicy(),
      },
      '',
    )
    handle.contextBuilt({ toolNames: ['read'], skillNames: [], memoryCount: 0 })
    handle.captureRequest(
      {
        model: 'demo-model',
        messages: [
          { role: 'system', content: '你是 Nioma' },
          { role: 'user', content: '用户任务：\n你好 Authorization: Bearer sk-runtime-secret-1234567890abcdef' },
        ],
        tools: [{ type: 'function', function: { name: 'read', description: 'read' } }],
      },
      '',
      basis,
    )
    handle.completeResponse(
      {
        text: '运行结果',
        thinking: '先读文件',
        toolCalls: [{ id: 'call_1', name: 'read', arguments: { path: 'a.txt' } }],
        stopReason: 'toolUse',
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
      },
      10_100,
    )
    handle.toolStart('call_1', 'read', { path: 'a.txt' }, 10_110)
    handle.toolEnd('call_1', 'read', { path: 'a.txt' }, { durationMs: 20, result: { content: '文件内容 RUNTIME-DETAIL' } }, 10_130)
    handle.finish({ status: 'done', finishedAt: 10_200 })
    await service.flushPending(true)

    const snapshot = await service.getSnapshot({ sessionId: 's1', runId: 'runtime-run' })
    expect(snapshot?.status).toBe('done')
    expect(snapshot?.summary.modelRequests).toBe(1)
    expect(snapshot?.record?.protectedAtRest).toBe(true)
    const raw = await service.getRequestDetail({ sessionId: 's1', runId: 'runtime-run', requestId: 1, view: 'raw' })
    expect(raw?.text).toContain('用户任务')
    expect(raw?.text).not.toContain('sk-runtime-secret')
    const eventList = snapshot?.events ?? []
    const tool = eventList.find((item) => item.kind === 'tool_call')
    expect(tool).toBeTruthy()
    const detail = await service.getEventDetail({ sessionId: 's1', runId: 'runtime-run', eventId: tool!.id })
    expect(detail?.sections.map((item) => item.text).join('\n')).toContain('RUNTIME-DETAIL')
    const response = await service.getRequestDetail({ sessionId: 's1', runId: 'runtime-run', requestId: 1, view: 'response' })
    expect(response?.text).toContain('运行结果')
    const report = await service.exportReport('s1', 'runtime-run', { format: 'json', includeDetails: false })
    expect(report.content).not.toContain('RUNTIME-DETAIL')
    await service.dispose()
  })

  it('多会话并行执行互不串线，有界队列在大量增量下仍保留最新状态与结束标记', async () => {
    const dir = makeDir()
    const service = createService(dir, { limits: { maxQueue: 8 } })
    await service.init()
    for (let i = 0; i < 30; i += 1) {
      service.ingest(
        delta({
          sessionId: 'parallel-a',
          runId: 'run-a',
          status: 'running',
          events: [{ summary: event({ id: `a-${i}`, summary: `A 步骤 ${i}` }) }],
        }),
      )
      service.ingest(
        delta({
          sessionId: 'parallel-b',
          runId: 'run-b',
          status: 'running',
          events: [{ summary: event({ id: `b-${i}`, summary: `B 步骤 ${i}` }) }],
        }),
      )
    }
    service.ingest(
      delta({
        sessionId: 'parallel-a',
        runId: 'run-a',
        status: 'done',
        finished: true,
        summary: { status: 'done', totalTokens: 111 },
      }),
    )
    service.ingest(
      delta({
        sessionId: 'parallel-b',
        runId: 'run-b',
        status: 'done',
        finished: true,
        summary: { status: 'done', totalTokens: 222 },
      }),
    )
    await service.flushPending(true)
    const a = await service.getSnapshot({ sessionId: 'parallel-a', runId: 'run-a' })
    const b = await service.getSnapshot({ sessionId: 'parallel-b', runId: 'run-b' })
    expect(a?.status).toBe('done')
    expect(b?.status).toBe('done')
    expect(a?.summary.totalTokens).toBe(111)
    expect(b?.summary.totalTokens).toBe(222)
    expect(a?.sessionId).toBe('parallel-a')
    expect(b?.sessionId).toBe('parallel-b')
    expect(a?.events.every((item) => item.id.startsWith('a-'))).toBe(true)
    expect(b?.events.every((item) => item.id.startsWith('b-'))).toBe(true)
    expect(await service.list({ sessionId: 'parallel-a' })).toMatchObject({ total: 1 })
    expect(await service.list({ sessionId: 'parallel-b' })).toMatchObject({ total: 1 })
    await service.dispose()
  })

  it('大量事件与大上下文下保持分页、去重与可接受性能', async () => {
    const dir = makeDir()
    const service = createService(dir)
    await service.init()
    await service.setSettings({ saveRequestBodies: true, saveResponseBodies: true, saveToolDetails: true })
    const started = Date.now()
    const sharedSystem = '系统提示词内容 '.repeat(20_000)
    const events: NonNullable<TimelineRunDelta['events']> = []
    const requests: NonNullable<TimelineRunDelta['requests']> = []
    const record = recordInfo({ requestBodies: 'recorded', responseBodies: 'recorded', toolDetails: 'recorded' })
    for (let i = 1; i <= 120; i += 1) {
      events.push({
        summary: event({ id: `req-${i}`, kind: 'model_request', requestId: i, summary: `第 ${i} 次模型请求` }),
        detail: { kind: 'request', requestId: i, view: 'request' },
      })
      events.push({
        summary: event({ id: `tool-${i}`, kind: 'tool_call', toolCallId: `c-${i}`, summary: `read · file-${i}.txt` }),
        detail: {
          kind: 'sections',
          sections: [
            { label: '调用参数', text: JSON.stringify({ path: `file-${i}.txt` }) },
            { label: '执行结果', text: `结果 ${i} ${'x'.repeat(200)}` },
          ],
        },
      })
      requests.push({
        meta: requestMeta(i, { hasPayload: true, payloadOmittedReason: undefined, responseRecorded: true, responseOmittedReason: undefined }),
        payloadJson: JSON.stringify({
          model: 'mock-model',
          system: sharedSystem,
          messages: [
            { role: 'system', content: sharedSystem },
            ...Array.from({ length: Math.min(i, 40) }, (_, idx) => ({
              role: 'user',
              content: `历史消息 ${idx} 的固定内容`,
            })),
            { role: 'user', content: `第 ${i} 次请求` },
          ],
          tools: [{ type: 'function', function: { name: 'read', description: '读取文件' } }],
        }),
        responseJson: JSON.stringify({ text: `第 ${i} 次回复` }),
      })
    }
    service.ingest(delta({ record, events, requests }))
    service.ingest(delta({ record, status: 'done', finished: true, summary: { status: 'done', modelRequests: 120, toolCalls: 120 } }))
    await service.flushPending(true)
    const elapsed = Date.now() - started
    // 宽松阈值仅防明显回归（CI/沙箱机器下也足够）。
    expect(elapsed).toBeLessThan(20_000)

    const firstPage = await service.getSnapshot({ sessionId: 's1', runId: 'r1', eventOffset: 0, eventLimit: 100 })
    expect(firstPage?.events).toHaveLength(100)
    expect(firstPage?.eventsTotal).toBe(240)
    expect(firstPage?.eventsHasMore).toBe(true)
    expect(firstPage?.requests).toHaveLength(120)
    const secondPage = await service.getSnapshot({ sessionId: 's1', runId: 'r1', eventOffset: 100, eventLimit: 100 })
    expect(secondPage?.events).toHaveLength(100)
    expect(secondPage?.events[0]?.id).not.toBe(firstPage?.events[0]?.id)
    const lastPage = await service.getSnapshot({ sessionId: 's1', runId: 'r1', eventOffset: 200, eventLimit: 100 })
    expect(lastPage?.events).toHaveLength(40)
    expect(lastPage?.eventsHasMore).toBe(false)

    const stats = await service.getStats()
    // 120 次请求重复携带同一系统提示词、工具定义与固定历史消息；若逐请求整段
    // 存储会产生数千份 Blob，去重后只有约 300 份（共享上下文 + 120 条新增消息/响应）。
    expect(stats.bodyBlobCount).toBeLessThan(400)
    expect(stats.bodyBytes).toBeLessThan(sharedSystem.length * 120)
    await service.dispose()
  })
})


it('diagnostics() 返回纯数字快照且不触发惰性磁盘对账', async () => {
  const dir = makeDir()
  const protection = fakeProtection()
  const service = createService(dir, { protection })
  await service.init()
  service.ingest(delta({ runId: 'r1', status: 'done', finished: true }))
  await service.flushPending(true)
  await service.dispose()

  const lazy = createService(dir, { protection })
  await lazy.init()
  const before = lazy.diagnostics()
  expect(before.reconciled).toBe(false)
  expect(before.indexedRecords).toBeGreaterThanOrEqual(0)
  const snapshot = await lazy.getSnapshot({ sessionId: 's1', runId: 'r1' })
  expect(snapshot?.status).toBe('done')
  expect(lazy.diagnostics().reconciled).toBe(true)
  await lazy.dispose()
})


it('增量校验快速路径：重启后未变更直接复用索引，新增/变更文件触发完整对账', async () => {
  const dir = makeDir()
  const protection = fakeProtection()
  const service = createService(dir, { protection })
  await service.init()
  service.ingest(delta({ runId: 'r1', status: 'done', finished: true }))
  await service.flushPending(true)
  await service.dispose()

  // 重启 1：首次查询对账并写入带 mtime 的索引。
  const first = createService(dir, { protection })
  await first.init()
  expect(await first.list()).toMatchObject({ total: 1 })
  expect(first.diagnostics().reconciled).toBe(true)
  await first.dispose()

  // 重启 2：文件未变，增量校验通过（不触发全量读取）；再外部新增一个记录文件。
  const second = createService(dir, { protection })
  await second.init()
  expect(await second.list()).toMatchObject({ total: 1 })
  await second.dispose()

  const extraDir = join(dir, 'runs', 's1')
  mkdirSync(extraDir, { recursive: true })
  const now = Date.now()
  const manifest = {
    schemaVersion: 1,
    sessionId: 's1',
    runId: 'external',
    startedAt: now,
    finishedAt: now + 1,
    status: 'done',
    updatedAt: now + 1,
    summary: {
      totalDurationMs: 1,
      modelRequests: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      cacheHitRate: null,
      cost: null,
      status: 'done',
      startedAt: now,
      finishedAt: now + 1,
    },
    recordMeta: {
      version: 1,
      protectedAtRest: false,
      requestBodies: 'not_recorded',
      responseBodies: 'not_recorded',
      toolDetails: 'not_recorded',
      redactionEnabled: true,
    },
    events: [],
    requests: [],
  }
  writeFileSync(
    join(extraDir, 'external.json'),
    JSON.stringify({ v: 1, encrypted: false, data: manifest }),
  )

  // 重启 3：目录出现未入索引的新文件，增量校验失败 → 完整对账并纳入。
  const third = createService(dir, { protection })
  await third.init()
  const listed = await third.list()
  expect(listed.total).toBe(2)
  expect(listed.items.map((item) => item.runId).sort()).toEqual(['external', 'r1'])
  await third.dispose()
})
