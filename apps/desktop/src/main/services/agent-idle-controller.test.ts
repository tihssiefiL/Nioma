import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentIdleController } from './agent-idle-controller'

afterEach(() => {
  vi.useRealTimers()
})

describe('AgentIdleController（Agent Runtime 空闲退出）', () => {
  it('空闲超时且允许退出时触发一次 stop', () => {
    vi.useFakeTimers()
    let stoppable = true
    let stops = 0
    const controller = new AgentIdleController({
      timeoutMs: 1000,
      canStop: () => stoppable,
      stop: () => {
        stops += 1
      },
      setTimer: (task, ms) => setTimeout(task, ms),
      clearTimer: (timer) => clearTimeout(timer),
    })
    controller.noteActivity()
    vi.advanceTimersByTime(999)
    expect(stops).toBe(0)
    vi.advanceTimersByTime(1)
    expect(stops).toBe(1)
    // 触发后不再重复 stop。
    vi.advanceTimersByTime(5000)
    expect(stops).toBe(1)
    controller.dispose()
  })

  it('有运行中任务时顺延，活动重置计时器', () => {
    vi.useFakeTimers()
    let stoppable = false
    let stops = 0
    const controller = new AgentIdleController({
      timeoutMs: 1000,
      canStop: () => stoppable,
      stop: () => {
        stops += 1
      },
      setTimer: (task, ms) => setTimeout(task, ms),
      clearTimer: (timer) => clearTimeout(timer),
    })
    controller.noteActivity()
    vi.advanceTimersByTime(800)
    controller.noteActivity()
    vi.advanceTimersByTime(900)
    expect(stops).toBe(0)
    // 不可退出：到期顺延，不调用 stop。
    vi.advanceTimersByTime(200)
    expect(stops).toBe(0)
    // 任务结束后再空闲一个完整周期才退出。
    stoppable = true
    vi.advanceTimersByTime(1000)
    expect(stops).toBe(1)
    controller.dispose()
  })

  it('timeout<=0 时禁用空闲退出（回滚开关）', () => {
    vi.useFakeTimers()
    let stops = 0
    const controller = new AgentIdleController({
      timeoutMs: 0,
      canStop: () => true,
      stop: () => {
        stops += 1
      },
      setTimer: (task, ms) => setTimeout(task, ms),
      clearTimer: (timer) => clearTimeout(timer),
    })
    expect(controller.enabled).toBe(false)
    controller.noteActivity()
    vi.advanceTimersByTime(60_000)
    expect(stops).toBe(0)
  })

  it('dispose 后不再触发退出', () => {
    vi.useFakeTimers()
    let stops = 0
    const controller = new AgentIdleController({
      timeoutMs: 1000,
      canStop: () => true,
      stop: () => {
        stops += 1
      },
      setTimer: (task, ms) => setTimeout(task, ms),
      clearTimer: (timer) => clearTimeout(timer),
    })
    controller.noteActivity()
    controller.dispose()
    vi.advanceTimersByTime(5000)
    expect(stops).toBe(0)
    controller.noteActivity()
    vi.advanceTimersByTime(5000)
    expect(stops).toBe(0)
  })
})
