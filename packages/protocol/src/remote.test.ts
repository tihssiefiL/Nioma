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
