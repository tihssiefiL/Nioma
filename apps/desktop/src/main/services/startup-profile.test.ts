import { afterEach, expect, it, vi } from 'vitest'
import { startStartupProfile } from './startup-profile'

afterEach(() => { vi.useRealTimers() })

it('keeps anonymous stage measurements and stops sampling after one minute', () => {
  vi.useFakeTimers()
  const { points, mark } = startStartupProfile()
  mark('hydrate.end', 50)
  expect(points[1]).toMatchObject({ phase: 'hydrate.end', count: 50, rss: expect.any(Number) })
  vi.advanceTimersByTime(61_000)
  expect(points.filter(p => p.phase === 'sample')).toHaveLength(119)
  expect(vi.getTimerCount()).toBe(0)
  const size = points.length
  mark('window')
  expect(points).toHaveLength(size)
})
