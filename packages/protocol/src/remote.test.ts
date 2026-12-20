import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REMOTE_CONFIG,
  DEFAULT_REMOTE_PERMISSIONS,
  REMOTE_RPC_METHODS,
  isRemotePermission,
  isRemoteRpcMethod,
  remoteSigningPayload,
  sanitizeRemoteConfig,
  stableStringify,
  validateRemoteConfig,
} from './remote'

describe('remote config', () => {
  it('defaults to disabled and valid', () => {
    expect(DEFAULT_REMOTE_CONFIG.enabled).toBe(false)
    expect(validateRemoteConfig(DEFAULT_REMOTE_CONFIG)).toBeNull()
  })

  it('sanitizes unknown values back to safe defaults', () => {
    const config = sanitizeRemoteConfig({ enabled: 'yes', port: '80' })
    expect(config.enabled).toBe(false)
    expect(config.port).toBe(DEFAULT_REMOTE_CONFIG.port)
  })

  it('rounds ports and rejects out-of-range values', () => {
    const config = sanitizeRemoteConfig({ enabled: true, port: 17891.7 })
    expect(config.enabled).toBe(true)
    expect(config.port).toBe(17892)
    expect(validateRemoteConfig({ enabled: true, port: 80 })).toContain('端口')
    expect(validateRemoteConfig({ enabled: true, port: 70000 })).toContain('端口')
  })
})

describe('remote permissions and methods', () => {
  it('recognizes declared permissions and rejects others', () => {
    for (const permission of DEFAULT_REMOTE_PERMISSIONS) expect(isRemotePermission(permission)).toBe(true)
    expect(isRemotePermission('delete')).toBe(false)
  })

  it('recognizes declared RPC methods', () => {
    for (const method of REMOTE_RPC_METHODS) expect(isRemoteRpcMethod(method)).toBe(true)
    expect(isRemoteRpcMethod('tasks/delete')).toBe(false)
    for (const method of ['projects/list', 'approvals/list', 'approvals/decide']) {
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
