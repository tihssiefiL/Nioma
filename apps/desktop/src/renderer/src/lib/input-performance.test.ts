// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import {
  clearInputPerformance, inputPerformanceSnapshot, recordComposerInput, startInputPerformance,
  stopInputPerformance, summarizeInputs,
} from './input-performance'

const environment = { appVersion: '1', platform: 'win32', arch: 'x64', electron: '45' }

afterEach(() => {
  stopInputPerformance()
  clearInputPerformance()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('uses nearest ranks, counts slow frames and distinguishes zero CPU from missing data', () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({
    frame: 100 - i * 5, delay: i, composing: i < 3, running: i < 2, messages: i,
  }))
  expect(summarizeInputs(samples, [0, 10])).toEqual({
    count: 20, frameP50Ms: 50, frameP95Ms: 95, frameMaxMs: 100, delayP95Ms: 18,
    slowCount: 11, composing: 3, running: 2, minMessages: 0, maxMessages: 19,
    cpuIntervals: 2, cpuMeanPercent: 5, cpuMaxPercent: 10,
  })
  expect(summarizeInputs(samples, [])?.cpuMeanPercent).toBeNull()
  expect(summarizeInputs([], [])).toBeNull()
})

it('skips baseline and idle CPU, stops after one minute and stores only aggregate data', async () => {
  vi.useFakeTimers()
  const rendererCpu = vi.fn().mockResolvedValueOnce(99).mockResolvedValueOnce(18).mockResolvedValue(2)
  vi.stubGlobal('nioma', { diagnostics: { rendererCpu } })
  const extra = { ...environment, privateValue: 'sensitive' }
  startInputPerformance(extra)
  await vi.advanceTimersByTimeAsync(100)
  recordComposerInput(performance.now(), 100, true, false)
  await vi.advanceTimersByTimeAsync(59900)
  const { active, reports } = inputPerformanceSnapshot()
  expect(active).toBe(false)
  expect(reports[0]).toMatchObject({ count: 1, maxMessages: 100, cpuMeanPercent: 18, cpuIntervals: 1 })
  expect(JSON.stringify(localStorage)).not.toContain('sensitive')
  const calls = rendererCpu.mock.calls.length
  await vi.advanceTimersByTimeAsync(2000)
  expect(rendererCpu).toHaveBeenCalledTimes(calls)
})

it('keeps the last ten completed runs and ignores empty runs and late frames', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('nioma', { diagnostics: { rendererCpu: vi.fn().mockRejectedValue(new Error()) } })
  for (let i = 0; i < 11; i++) {
    startInputPerformance(environment)
    recordComposerInput(performance.now(), i, false, false)
    await vi.advanceTimersByTimeAsync(50)
    stopInputPerformance()
  }
  startInputPerformance(environment)
  recordComposerInput(performance.now(), 99, false, false)
  stopInputPerformance()
  await vi.advanceTimersByTimeAsync(50)
  const { reports } = inputPerformanceSnapshot()
  expect(reports).toHaveLength(10)
  expect(reports[0]?.maxMessages).toBe(10)
  expect(reports[9]?.maxMessages).toBe(1)
  clearInputPerformance()
  expect(inputPerformanceSnapshot().reports).toEqual([])
})
