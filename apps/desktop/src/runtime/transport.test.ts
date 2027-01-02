import { describe, expect, it, vi } from 'vitest'
import { attachRuntimeBootstrap, type RuntimeProcessLike, type RuntimeSideChannel } from './transport'

describe('attachRuntimeBootstrap', () => {
  it('connects through Electron parentPort + MessagePort bootstrap', () => {
    let parentListener: ((event: { data?: unknown; ports?: unknown[] }) => void) | undefined
    const parentPort = {
      on: (_event: 'message', listener: (event: { data?: unknown; ports?: unknown[] }) => void) => {
        parentListener = listener
      },
    }
    const portListeners: Array<(event: unknown) => void> = []
    const posted: unknown[] = []
    const messagePort = {
      postMessage: (message: unknown) => { posted.push(message) },
      on: (_event: 'message', listener: (event: unknown) => void) => { portListeners.push(listener) },
      start: vi.fn(),
    }
    const proc: RuntimeProcessLike = { parentPort }
    const state: { channel: RuntimeSideChannel | null } = { channel: null }
    expect(attachRuntimeBootstrap(proc, (ready) => { state.channel = ready })).toBe(true)
    expect(state.channel).toBeNull()
    parentListener?.({ data: { type: 'bootstrap', bootId: 'b1' }, ports: [messagePort] })
    expect(state.channel).not.toBeNull()
    const channel = state.channel as RuntimeSideChannel
    expect(messagePort.start).toHaveBeenCalledTimes(1)
    const received: unknown[] = []
    channel.onMessage((message) => received.push(message))
    portListeners[0]?.({ data: { hello: 1 } })
    expect(received).toEqual([{ hello: 1 }])
    channel.postMessage({ ping: 1 })
    expect(posted).toEqual([{ ping: 1 }])
  })

  it('connects through Node child_process IPC bootstrap', () => {
    const listeners: Array<(message: unknown) => void> = []
    const proc = {
      send: vi.fn(),
      on: (_event: string, next: (message: unknown) => void) => {
        listeners.push(next)
      },
    }
    const state: { channel: RuntimeSideChannel | null } = { channel: null }
    expect(attachRuntimeBootstrap(proc, (ready) => { state.channel = ready })).toBe(true)
    listeners[0]?.({ type: 'other' })
    expect(state.channel).toBeNull()
    listeners[0]?.({ type: 'bootstrap', bootId: 'b1' })
    expect(state.channel).not.toBeNull()
    const channel = state.channel as RuntimeSideChannel
    const incoming: unknown[] = []
    channel.onMessage((message) => incoming.push(message))
    expect(listeners).toHaveLength(2)
    channel.postMessage({ ping: 1 })
    listeners[1]?.({ hello: 2 })
    expect(proc.send).toHaveBeenCalledWith({ ping: 1 })
    expect(incoming).toEqual([{ hello: 2 }])
  })

  it('returns false when no transport exists', () => {
    expect(attachRuntimeBootstrap({}, () => undefined)).toBe(false)
  })
})
