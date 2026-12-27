import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REMOTE_CONFIG,
  REMOTE_ATTACHMENT_LIMITS,
  REMOTE_CAPABILITIES,
  REMOTE_RPC_METHODS,
  isRemoteInteractionKind,
  isRemoteRpcMethod,
  remoteSigningPayload,
  sanitizeRemoteConfig,
  stableStringify,
} from './remote'

describe('remote config', () => {
  it('defaults to disabled and valid', () => {
    expect(DEFAULT_REMOTE_CONFIG.enabled).toBe(false)
  })

  it('sanitizes unknown values back to safe defaults', () => {
    const config = sanitizeRemoteConfig({ enabled: 'yes', port: '80' })
    expect(config.enabled).toBe(false)
  })

  it('drops obsolete local ports', () => {
    expect(sanitizeRemoteConfig({enabled: true, port: 17891})).toEqual({enabled: true})
  })

  it('keeps a trimmed, bounded optional desktop name', () => {
    expect(sanitizeRemoteConfig({enabled: true, desktopName: '  书房 MacBook  '})).toEqual({
      enabled: true,
      desktopName: '书房 MacBook',
    })
    expect(sanitizeRemoteConfig({enabled: true, desktopName: '   '})).toEqual({enabled: true})
    expect(
      Array.from(sanitizeRemoteConfig({enabled: true, desktopName: 'x'.repeat(50)}).desktopName ?? ''),
    ).toHaveLength(40)
  })
})

describe('remote interaction kinds and methods', () => {
  it('recognizes declared interaction kinds and rejects others', () => {
    for (const kind of ['approval', 'ask_user', 'plan']) {
      expect(isRemoteInteractionKind(kind)).toBe(true)
    }
    expect(isRemoteInteractionKind('tool')).toBe(false)
  })

  it('recognizes declared RPC methods', () => {
    for (const method of REMOTE_RPC_METHODS) expect(isRemoteRpcMethod(method)).toBe(true)
    expect(isRemoteRpcMethod('tasks/delete')).toBe(false)
    for (const method of ['projects/list', 'interactions/list', 'interactions/respond']) {
      expect(isRemoteRpcMethod(method)).toBe(true)
    }
  })

  it('recognizes attachment upload and turn-change methods', () => {
    for (const method of [
      'attachments/begin',
      'attachments/chunk',
      'attachments/finish',
      'attachments/abort',
      'changes/list',
      'changes/get',
    ]) {
      expect(isRemoteRpcMethod(method)).toBe(true)
      expect(REMOTE_RPC_METHODS).toContain(method)
    }
    expect(isRemoteRpcMethod('attachments/delete')).toBe(false)
  })

  it('recognizes the rename methods', () => {
    for (const method of [
      'sessions/rename',
      'sessions/setStarred',
      'sessions/setArchived',
      'sessions/remove',
      'projects/rename',
    ]) {
      expect(isRemoteRpcMethod(method)).toBe(true)
      expect(REMOTE_RPC_METHODS).toContain(method)
    }
  })
})

describe('remote capabilities and attachment limits', () => {
  it('declares explicit capability markers instead of inferring from sessions/send', () => {
    expect(REMOTE_CAPABILITIES.ATTACHMENTS).toBe('attachments')
    expect(REMOTE_CAPABILITIES.TURN_CHANGES).toBe('turn-changes')
    expect(REMOTE_CAPABILITIES.RUN_STATUS).toBe('run-status')
    expect(Object.values(REMOTE_CAPABILITIES)).not.toContain('sessions/send')
  })

  it('keeps attachment limits aligned with the desktop attachment service', () => {
    expect(REMOTE_ATTACHMENT_LIMITS.maxPerTurn).toBe(8)
    expect(REMOTE_ATTACHMENT_LIMITS.maxImageBytes).toBe(10 * 1024 * 1024)
    expect(REMOTE_ATTACHMENT_LIMITS.maxFileBytes).toBe(20 * 1024 * 1024)
    // 分块 base64 编码后必须仍远小于 iroh 单条消息 1 MiB 上限。
    expect(Math.ceil(REMOTE_ATTACHMENT_LIMITS.chunkSize / 3) * 4).toBeLessThan(512 * 1024)
    expect(REMOTE_ATTACHMENT_LIMITS.maxPendingUploads).toBeLessThanOrEqual(REMOTE_ATTACHMENT_LIMITS.maxPerTurn)
  })

  it('declares the session-tasks capability and task status method', () => {
    expect(REMOTE_CAPABILITIES.SESSION_TASKS).toBe('session-tasks')
    expect(REMOTE_RPC_METHODS).toContain('sessions/setTaskStatus')
  })

  it('signs attachment chunk requests with stable params', () => {
    const a = remoteSigningPayload({
      requestId: 'r-chunk',
      deviceId: 'd1',
      method: 'attachments/chunk',
      issuedAt: 10,
      params: { uploadId: 'ra-1', index: 1, data: 'QUJD' },
    })
    const b = remoteSigningPayload({
      requestId: 'r-chunk',
      deviceId: 'd1',
      method: 'attachments/chunk',
      issuedAt: 10,
      params: { data: 'QUJD', index: 1, uploadId: 'ra-1' },
    })
    expect(a).toBe(b)
    expect(a).toContain('"index":1')
  })
})

describe('remote signing payload', () => {
  it('is stable regardless of object key order', () => {
    const a = remoteSigningPayload({
      requestId: 'r1',
      deviceId: 'd1',
      method: 'tasks/submit',
      issuedAt: 1000,
      params: { b: 1, a: [{ z: 1, y: 2 }] },
    })
    const b = remoteSigningPayload({
      issuedAt: 1000,
      params: { a: [{ y: 2, z: 1 }], b: 1 },
      method: 'tasks/submit',
      deviceId: 'd1',
      requestId: 'r1',
    })
    expect(a).toBe(b)
    expect(a).toContain('"requestId":"r1"')
  })

  it('omits undefined fields and differs when request id changes', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}')
    const base = { deviceId: 'd1', method: 'hello', issuedAt: 1 }
    expect(remoteSigningPayload({ ...base, requestId: 'r1' })).not.toBe(
      remoteSigningPayload({ ...base, requestId: 'r2' }),
    )
  })
})

describe('28-A general sessions contract', () => {
  it('declares the general-sessions capability, tool toggle and stop methods', () => {
    expect(REMOTE_CAPABILITIES.GENERAL_SESSIONS).toBe('general-sessions')
    expect(REMOTE_RPC_METHODS).toEqual(expect.arrayContaining(['sessions/setTools', 'sessions/stop']))
    expect(isRemoteInteractionKind('host_confirm')).toBe(true)
  })

  it('parses the shared sanitized sample on the desktop side', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const sample = JSON.parse(
      readFileSync(join(__dirname, 'fixtures/remote-general-sessions.json'), 'utf8'),
    ) as {
      helloResult: {
        protocolVersion: number
        methods: string[]
        limits: { listLimitMax: number; submitMaxTtlMs: number }
        capabilities: string[]
      }
      sessionsListResult: { items: Array<Record<string, unknown>> }
      sendGeneralCreate: Record<string, unknown>
      sendGeneralContinue: Record<string, unknown>
      setToolsParams: Record<string, unknown>
      setToolsResult: Record<string, unknown>
      stopParams: Record<string, unknown>
      stopResult: Record<string, unknown>
      hostConfirmEntry: Record<string, unknown>
    }

    // hello：能力协商按显式标记进行，不从版本号推断
    expect(sample.helloResult.capabilities).toContain(REMOTE_CAPABILITIES.GENERAL_SESSIONS)
    expect(sample.helloResult.methods).toEqual(
      expect.arrayContaining(['sessions/setTools', 'sessions/stop']),
    )

    // 列表：项目会话没有 tools，通用会话带 scope / tools / toolsLocked / activeRunId
    const [project, general, oldChat] = sample.sessionsListResult.items
    expect(project).toMatchObject({ scope: 'project', projectId: 'p-demo' })
    expect(project).not.toHaveProperty('tools')
    expect(general).toMatchObject({
      scope: 'general',
      projectId: '',
      tools: 'auto',
      toolsLocked: false,
      activeRunId: 'r-2',
    })
    // 旧纯对话按 general + tools=off 呈现
    expect(oldChat).toMatchObject({ scope: 'general', projectId: '', tools: 'off' })

    // 发送：新建通用会话不带 projectId；续聊带 sessionId
    expect(sample.sendGeneralCreate).toEqual({
      scope: 'general',
      tools: 'auto',
      content: '查看电脑上的 Node 版本',
    })
    expect(sample.sendGeneralCreate).not.toHaveProperty('projectId')
    expect(sample.sendGeneralContinue).toMatchObject({ scope: 'general', sessionId: 's-general-1' })

    // 工具开关与停止参数
    expect(sample.setToolsParams).toMatchObject({ sessionId: 's-general-1', tools: 'off', expectedTools: 'auto' })
    expect(sample.setToolsResult).toMatchObject({ tools: 'off', toolsLocked: false })
    expect(sample.stopParams).toMatchObject({ sessionId: 's-general-1', runId: 'r-2' })
    expect(sample.stopResult).toMatchObject({ sessionId: 's-general-1', runId: 'r-2', stopped: true })

    // 仅电脑可处理的事项：host_confirm
    expect(sample.hostConfirmEntry).toMatchObject({ kind: 'host_confirm', projectId: '' })
    expect(isRemoteInteractionKind(sample.hostConfirmEntry.kind)).toBe(true)
  })

})

describe('remote auto mode contract', () => {
  it('declares the auto-mode capability and setAutoMode method', () => {
    expect(REMOTE_CAPABILITIES.AUTO_MODE).toBe('auto-mode')
    expect(REMOTE_RPC_METHODS).toContain('sessions/setAutoMode')
  })

  it('accepts autoMode on a conversation summary and the setAutoMode params shape', () => {
    const conv: import('./remote').RemoteConversation = {
      id: 's-1',
      projectId: 'p-1',
      scope: 'project',
      title: '修复登录',
      updatedAt: 1,
      running: false,
      autoMode: true,
    }
    expect(conv.autoMode).toBe(true)
    const params: import('./remote').RemoteSessionSetAutoModeParams = {
      sessionId: 's-1',
      autoMode: false,
      expectedAutoMode: true,
    }
    expect(params.expectedAutoMode).toBe(true)
  })
})
