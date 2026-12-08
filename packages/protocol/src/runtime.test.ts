import { describe, expect, it } from 'vitest'
import {
  createRuntimeRequest,
  createRuntimeResponse,
  isRuntimeEvent,
  isRuntimeRequest,
  isRuntimeResponse,
  RUNTIME_PROTOCOL_VERSION,
} from './runtime'

describe('runtime protocol', () => {
  it('creates a typed request', () => {
    const request = createRuntimeRequest('req-1', 'handshake', {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      clientId: 'client-1',
    })

    expect(request).toEqual({
      kind: 'request',
      id: 'req-1',
      method: 'handshake',
      payload: { protocolVersion: 1, clientId: 'client-1' },
    })
  })

  it('guards requests, responses and events', () => {
    expect(isRuntimeRequest(createRuntimeRequest('1', 'getState', {}))).toBe(true)
    expect(isRuntimeResponse(createRuntimeResponse('1', true, { status: 'idle' }))).toBe(true)
    expect(
      isRuntimeEvent({ kind: 'event', type: 'run.started', runId: 'run-1', sessionId: 's-1' }),
    ).toBe(true)
    // 宿主生成的恢复快照也走同一条事件队列，守卫同样认它。
    expect(
      isRuntimeEvent({ kind: 'event', type: 'run.snapshot', runId: 'run-1', sessionId: 's-1' }),
    ).toBe(true)

    expect(isRuntimeRequest({ kind: 'response' })).toBe(false)
    expect(isRuntimeResponse({ kind: 'request' })).toBe(false)
    expect(isRuntimeEvent({ kind: 'event', type: 'run.started' })).toBe(false)
  })
})
