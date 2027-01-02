import { describe, expect, it } from 'vitest'
import { CoreEventBus } from './event-bus'

describe('CoreEventBus', () => {
  it('emits ordered events, supports unsubscribe and isolates listener errors', () => {
    const bus = new CoreEventBus(2)
    const seen: number[] = []
    const off = bus.subscribe((event) => seen.push(event.id))
    bus.subscribe(() => { throw new Error('boom') })
    bus.emit('files.write', { path: 'a.txt' })
    bus.emit('files.delete', { path: 'a.txt' })
    off()
    bus.emit('memory.add', { text: 'x' })
    expect(seen).toEqual([1, 2])
    expect(bus.replaySince(2).events.map((event) => event.method)).toEqual(['memory.add'])
  })

  it('reports replay gaps when history is trimmed', () => {
    const bus = new CoreEventBus(2)
    bus.emit('a')
    bus.emit('b')
    bus.emit('c')
    expect(bus.replaySince(0)).toMatchObject({ gap: true, oldest: 2 })
    expect(bus.replaySince(1).events.map((event) => event.method)).toEqual(['b', 'c'])
    expect(bus.replaySince(3)).toEqual({ events: [], gap: false, oldest: 2 })
  })
})
