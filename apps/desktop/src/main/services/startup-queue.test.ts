import { describe, expect, it } from 'vitest'
import { StartupTaskQueue } from './startup-queue'

/** 同步执行的调度器：测试里手动确定性地推进队列。 */
function manualSchedule(): { schedule: (task: () => void) => void; flush: () => void } {
  const queue: Array<() => void> = []
  return {
    schedule: (task) => {
      queue.push(task)
    },
    flush: () => {
      while (queue.length > 0) queue.shift()!()
    },
  }
}

describe('StartupTaskQueue（O4 非首屏任务延后）', () => {
  it('defer=false 时 add 当场同步执行，保持原启动顺序', () => {
    const order: string[] = []
    const queue = new StartupTaskQueue({ defer: false })
    queue.add('a', () => order.push('a'))
    queue.add('b', () => {
      order.push('b')
      return Promise.resolve()
    })
    queue.add('c', () => order.push('c'))
    expect(order).toEqual(['a', 'b', 'c'])
    expect(queue.pending).toBe(0)
  })

  it('defer=true 时先排队，run() 后按顺序、任务间让出且等待异步任务落定', async () => {
    const order: string[] = []
    const { schedule, flush } = manualSchedule()
    const queue = new StartupTaskQueue({ defer: true, schedule })
    queue.add('a', () => order.push('a'))
    queue.add('b', async () => {
      order.push('b:start')
      await Promise.resolve()
      order.push('b:end')
    })
    queue.add('c', () => order.push('c'))

    expect(order).toEqual([])
    expect(queue.pending).toBe(3)

    queue.run()
    // 每次调度只推进一步，任务 b 未落定前不应执行 c。
    flush()
    expect(order).toEqual(['a', 'b:start'])
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['a', 'b:start', 'b:end'])
    flush()
    expect(order).toEqual(['a', 'b:start', 'b:end', 'c'])
    expect(queue.pending).toBe(0)

    // 重复 run 幂等。
    queue.run()
    flush()
    expect(order).toEqual(['a', 'b:start', 'b:end', 'c'])
  })

  it('单个任务抛错或 reject 不影响后续任务执行', async () => {
    const errors: Array<{ name: string; message: string }> = []
    const order: string[] = []
    const { schedule, flush } = manualSchedule()
    const queue = new StartupTaskQueue({
      defer: true,
      schedule,
      onError: (name, error) => errors.push({ name, message: String(error) }),
    })
    queue.add('throws', () => {
      throw new Error('sync boom')
    })
    queue.add('rejects', () => Promise.reject(new Error('async boom')))
    queue.add('ok', () => order.push('ok'))

    queue.run()
    flush()
    await Promise.resolve()
    await Promise.resolve()
    flush()
    flush()
    expect(errors.map((item) => item.name)).toEqual(['throws', 'rejects'])
    expect(order).toEqual(['ok'])
  })

  it('run() 之后追加的任务不阻塞调用方，并在下一次让出时执行', () => {
    const order: string[] = []
    const { schedule, flush } = manualSchedule()
    const queue = new StartupTaskQueue({ defer: true, schedule })
    queue.run()
    queue.add('late', () => order.push('late'))
    expect(order).toEqual([])
    flush()
    expect(order).toEqual(['late'])
  })
})
