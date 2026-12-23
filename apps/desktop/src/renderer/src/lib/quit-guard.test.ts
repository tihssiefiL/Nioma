import { describe, expect, it, vi } from 'vitest'
import { QUIT_CONFIRM_MS } from '@nioma/protocol'
import { QuitGuard, type QuitGuardConfig, type QuitGuardTiming, type QuitGuardView } from './quit-guard'

class FakeHost {
  private readonly listeners = new Map<string, Set<(event: Event) => void>>()

  addEventListener(type: string, listener: (event: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string, event: Event): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

interface FakeClock {
  timing: QuitGuardTiming
  advance(ms: number): void
  flushFrame(): void
  pendingFrames(): number
}

function createClock(): FakeClock {
  let now = 0
  let nextId = 1
  const frames = new Map<number, () => void>()
  return {
    timing: {
      now: () => now,
      requestFrame: (callback) => {
        const id = nextId
        nextId += 1
        frames.set(id, callback)
        return id
      },
      cancelFrame: (handle) => {
        frames.delete(handle)
      },
    },
    advance(ms) {
      now += ms
    },
    flushFrame() {
      const first = frames.entries().next()
      if (first.done) throw new Error('no frame scheduled')
      frames.delete(first.value[0])
      first.value[1]()
    },
    pendingFrames: () => frames.size,
  }
}

function keyEvent(overrides: Record<string, unknown> = {}): Event {
  return {
    key: 'q',
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    ...overrides,
  } as unknown as Event
}

const config = (overrides: Partial<QuitGuardConfig> = {}): QuitGuardConfig => ({
  platform: 'darwin',
  mode: 'confirm',
  holdMs: 1000,
  blocked: false,
  ...overrides,
})

function setup(overrides: Partial<QuitGuardConfig> = {}) {
  const host = new FakeHost()
  const clock = createClock()
  const views: Array<QuitGuardView | null> = []
  const onQuit = vi.fn()
  const guard = new QuitGuard({
    host,
    config: config(overrides),
    timing: clock.timing,
    onView: (view) => views.push(view),
    onQuit,
  })
  guard.start()
  return {
    host,
    clock,
    views,
    onQuit,
    guard,
    latest: () => views[views.length - 1],
  }
}

describe('QuitGuard', () => {
  it('asks for a second ⌘Q within the confirm window before quitting', () => {
    const { host, clock, onQuit, latest } = setup()
    host.emit('keydown', keyEvent())
    expect(latest()).toEqual({ mode: 'confirm', quitKey: '⌘Q', progress: 1 })
    expect(onQuit).not.toHaveBeenCalled()

    clock.advance(QUIT_CONFIRM_MS - 1)
    host.emit('keydown', keyEvent())
    expect(onQuit).toHaveBeenCalledTimes(1)
    expect(latest()).toBeNull()
  })

  it('expires the confirm window and does not quit on a later press', () => {
    const { host, clock, onQuit, latest } = setup()
    host.emit('keydown', keyEvent())
    clock.advance(QUIT_CONFIRM_MS + 1)
    clock.flushFrame()
    expect(latest()).toBeNull()
    expect(onQuit).not.toHaveBeenCalled()

    host.emit('keydown', keyEvent())
    expect(latest()).toEqual({ mode: 'confirm', quitKey: '⌘Q', progress: 1 })
    expect(onQuit).not.toHaveBeenCalled()
  })

  it('counts down the confirm prompt progress while a frame is ticking', () => {
    const { host, clock, latest } = setup()
    host.emit('keydown', keyEvent())
    clock.advance(QUIT_CONFIRM_MS / 2)
    clock.flushFrame()
    expect(latest()?.progress).toBeCloseTo(0.5)
  })

  it('quits after holding the key for the configured duration', () => {
    const { host, clock, onQuit, latest } = setup({ mode: 'hold', holdMs: 1500 })
    host.emit('keydown', keyEvent())
    expect(latest()).toEqual({ mode: 'hold', quitKey: '⌘Q', progress: 0 })

    clock.advance(750)
    clock.flushFrame()
    expect(latest()?.progress).toBeCloseTo(0.5)
    expect(onQuit).not.toHaveBeenCalled()

    clock.advance(750)
    clock.flushFrame()
    expect(onQuit).toHaveBeenCalledTimes(1)
    expect(latest()).toBeNull()
  })

  it('cancels a hold when the key is released', () => {
    const { host, clock, onQuit, latest } = setup({ mode: 'hold', holdMs: 1500 })
    host.emit('keydown', keyEvent())
    clock.advance(500)
    host.emit('keyup', keyEvent())
    expect(latest()).toBeNull()
    expect(clock.pendingFrames()).toBe(0)

    clock.advance(5000)
    expect(onQuit).not.toHaveBeenCalled()
  })

  it('ignores auto-repeat keydowns in both modes', () => {
    const { host, clock, onQuit, latest } = setup()
    host.emit('keydown', keyEvent({ repeat: true }))
    expect(latest()).toBeUndefined()
    expect(onQuit).not.toHaveBeenCalled()

    host.emit('keydown', keyEvent())
    clock.advance(100)
    host.emit('keydown', keyEvent({ repeat: true }))
    expect(onQuit).not.toHaveBeenCalled()
    expect(latest()?.mode).toBe('confirm')

    const hold = setup({ mode: 'hold', holdMs: 1000 })
    hold.host.emit('keydown', keyEvent())
    hold.clock.advance(500)
    hold.host.emit('keydown', keyEvent({ repeat: true }))
    expect(hold.onQuit).not.toHaveBeenCalled()
    expect(hold.latest()?.mode).toBe('hold')
  })

  it('ignores the quit key while shortcut recording is active', () => {
    const { host, guard, onQuit, latest } = setup({ blocked: true })
    host.emit('keydown', keyEvent())
    expect(latest()).toBeUndefined()

    guard.update({ blocked: false })
    host.emit('keydown', keyEvent())
    expect(latest()?.mode).toBe('confirm')
    expect(onQuit).not.toHaveBeenCalled()
  })

  it('cancels on window blur', () => {
    const { host, onQuit, latest } = setup()
    host.emit('keydown', keyEvent())
    host.emit('blur', {} as Event)
    expect(latest()).toBeNull()
    expect(onQuit).not.toHaveBeenCalled()
  })

  it('only matches the platform quit shortcut', () => {
    const mac = setup()
    mac.host.emit('keydown', keyEvent({ ctrlKey: true, metaKey: false }))
    mac.host.emit('keydown', keyEvent({ shiftKey: true }))
    expect(mac.latest()).toBeUndefined()

    const windows = setup({ platform: 'win32' })
    windows.host.emit('keydown', keyEvent({ metaKey: false, ctrlKey: true }))
    expect(windows.latest()).toEqual({ mode: 'confirm', quitKey: 'Ctrl+Q', progress: 1 })
  })

  it('applies config updates on the next press', () => {
    const { host, clock, guard, onQuit, latest } = setup()
    guard.update({ mode: 'hold', holdMs: 800 })
    host.emit('keydown', keyEvent())
    expect(latest()).toEqual({ mode: 'hold', quitKey: '⌘Q', progress: 0 })

    clock.advance(800)
    clock.flushFrame()
    expect(onQuit).toHaveBeenCalledTimes(1)
  })

  it('stops listening after dispose', () => {
    const { host, guard, latest, clock } = setup()
    host.emit('keydown', keyEvent())
    guard.dispose()
    expect(latest()).toBeNull()
    expect(clock.pendingFrames()).toBe(0)
    expect(host.count('keydown')).toBe(0)
    expect(host.count('keyup')).toBe(0)
    expect(host.count('blur')).toBe(0)

    host.emit('keydown', keyEvent())
    expect(latest()).toBeNull()
  })
})
