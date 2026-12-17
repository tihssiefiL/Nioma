import { describe, expect, it } from 'vitest'
import {
  createTerminalRuntimeEvent,
  createTerminalRuntimeRequest,
  createTerminalRuntimeResponse,
  isProfileId,
  isTerminalEvent,
  isTerminalRuntimeEvent,
  isTerminalRuntimeRequest,
  isTerminalRuntimeResponse,
  isValidCols,
  isValidRows,
  PROFILE_IDS,
  TERMINAL_IPC,
  TERMINAL_LIMITS,
  TERMINAL_RUNTIME_PROTOCOL_VERSION,
} from './terminal'

describe('terminal protocol', () => {
  it('keeps channel names stable and distinct', () => {
    const values = Object.values(TERMINAL_IPC)
    expect(new Set(values).size).toBe(values.length)
    expect(TERMINAL_IPC.EVENT).toBe('terminal:event')
    expect(TERMINAL_RUNTIME_PROTOCOL_VERSION).toBe(2)
  })

  it('recognises profile ids and rejects unknown ones', () => {
    for (const id of PROFILE_IDS) expect(isProfileId(id)).toBe(true)
    expect(isProfileId('fish')).toBe(false)
    expect(isProfileId('')).toBe(false)
    expect(isProfileId(1)).toBe(false)
  })

  it('validates terminal dimensions as integers within limits', () => {
    expect(isValidCols(TERMINAL_LIMITS.minCols)).toBe(true)
    expect(isValidCols(TERMINAL_LIMITS.maxCols)).toBe(true)
    expect(isValidCols(TERMINAL_LIMITS.minCols - 1)).toBe(false)
    expect(isValidCols(TERMINAL_LIMITS.maxCols + 1)).toBe(false)
    expect(isValidCols(80.5)).toBe(false)
    expect(isValidCols('80')).toBe(false)

    expect(isValidRows(TERMINAL_LIMITS.minRows)).toBe(true)
    expect(isValidRows(TERMINAL_LIMITS.maxRows)).toBe(true)
    expect(isValidRows(TERMINAL_LIMITS.maxRows + 1)).toBe(false)
    expect(isValidRows(0)).toBe(false)
  })

  it('builds and guards terminal runtime requests', () => {
    const request = createTerminalRuntimeRequest('boot-1', 'req-1', 'resize', {
      id: 'term-1',
      cols: 100,
      rows: 30,
    })
    expect(request).toEqual({
      kind: 'request',
      bootId: 'boot-1',
      id: 'req-1',
      method: 'resize',
      payload: { id: 'term-1', cols: 100, rows: 30 },
    })
    expect(isTerminalRuntimeRequest(request)).toBe(true)
    expect(isTerminalRuntimeRequest({ kind: 'request', id: '1', method: 'write' })).toBe(false)
    expect(isTerminalRuntimeRequest({ kind: 'response' })).toBe(false)
  })

  it('guards responses and events', () => {
    const response = createTerminalRuntimeResponse('boot-1', 'req-1', true, { accepted: true })
    expect(isTerminalRuntimeResponse(response)).toBe(true)
    expect(isTerminalRuntimeResponse({ kind: 'response', id: '1', ok: true })).toBe(false)

    const event = createTerminalRuntimeEvent('boot-1', { kind: 'data', id: 't1', seq: 1, data: 'x' })
    expect(isTerminalRuntimeEvent(event)).toBe(true)
    expect(isTerminalRuntimeEvent({ kind: 'event', bootId: 'boot-1', event: { kind: 'data' } })).toBe(
      false,
    )
  })

  it('validates each terminal event variant', () => {
    expect(isTerminalEvent({ kind: 'started', id: 't1' })).toBe(true)
    expect(isTerminalEvent({ kind: 'data', id: 't1', seq: 1, data: 'ok' })).toBe(true)
    expect(isTerminalEvent({ kind: 'exit', id: 't1', lastSeq: 3, code: 0 })).toBe(true)
    expect(isTerminalEvent({ kind: 'exit', id: 't1', lastSeq: 3, code: null, signal: 9 })).toBe(
      true,
    )
    expect(
      isTerminalEvent({
        kind: 'error',
        id: 't1',
        lastSeq: 2,
        code: 'TERMINAL_OUTPUT_LIMIT',
        truncated: true,
      }),
    ).toBe(true)

    expect(isTerminalEvent({ kind: 'data', id: 't1', seq: 1 })).toBe(false)
    expect(isTerminalEvent({ kind: 'exit', id: 't1', lastSeq: 1 })).toBe(false)
    expect(isTerminalEvent({ kind: 'error', id: 't1', lastSeq: 1, code: 'X' })).toBe(false)
    expect(isTerminalEvent({ kind: 'nope', id: 't1' })).toBe(false)
    expect(isTerminalEvent(null)).toBe(false)
  })
})
