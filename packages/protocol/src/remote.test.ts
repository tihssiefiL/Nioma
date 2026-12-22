import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REMOTE_CONFIG,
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
