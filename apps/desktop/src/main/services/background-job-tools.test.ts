import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import { BackgroundJobs } from './background-jobs'
import { createBackgroundJobTools } from './background-job-tools'
import { extractText } from './tool-events'

function setup(run?: (command: string, signal: AbortSignal, onChunk: (text: string) => void) => Promise<void>) {
  const store = new BackgroundJobs()
  let counter = 0
  const tools = createBackgroundJobTools(pi, Type, {
    store,
    sessionId: 's1',
    newId: () => `job-${++counter}`,
    run:
      run ??
      ((_command, _signal, onChunk) => {
        onChunk('hello\n')
        return new Promise<void>((resolve) => setTimeout(resolve, 5))
      }),
  })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  async function call(name: string, args: Record<string, unknown>) {
    const tool = byName.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    const result = await (
      tool.execute as unknown as (
        id: string,
        params: Record<string, unknown>,
      ) => Promise<{ content: unknown; isError?: boolean }>
    )('call-1', args)
    return { text: extractText(result.content as never), isError: result.isError }
  }
  return { store, call }
}

describe('background job tools', () => {
  it('starts a job and returns its id without waiting for the command', async () => {
    const { call, store } = setup()
    const { text, isError } = await call('bash_background', { command: 'bun run build' })

    expect(isError).toBeUndefined()
    expect(text).toContain('作业 id：job-1')
    expect(store.get('job-1')?.command).toBe('bun run build')
  })

  it('refuses an empty command', async () => {
    const { call } = setup()
    const { isError, text } = await call('bash_background', { command: '   ' })
    expect(isError).toBe(true)
    expect(text).toContain('命令不能为空')
  })

  it('reports status and output, then reads only the new part', async () => {
    const { call } = setup()
    await call('bash_background', { command: 'echo hi' })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const first = await call('job_output', { jobId: 'job-1' })
    expect(first.text).toContain('已完成')
    expect(first.text).toContain('hello')
    expect(first.isError).toBeUndefined()

    const second = await call('job_output', { jobId: 'job-1', offset: 6 })
    expect(second.text).not.toContain('hello')
  })

  it('cancels a running job and rejects unknown ids', async () => {
    const { call } = setup(
      (_command, signal, onChunk) =>
        new Promise<void>((_resolve, reject) => {
          onChunk('listening\n')
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        }),
    )
    await call('bash_background', { command: 'dev server' })

    const cancelled = await call('job_cancel', { jobId: 'job-1' })
    expect(cancelled.text).toContain('已停止作业 job-1')

    const missing = await call('job_cancel', { jobId: 'nope' })
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('JOB_NOT_FOUND')

    const readMissing = await call('job_output', { jobId: 'nope' })
    expect(readMissing.isError).toBe(true)
  })

  it('surfaces the running cap as a readable error', async () => {
    const { call } = setup(
      () => new Promise<void>(() => undefined),
    )
    for (const index of [1, 2, 3]) {
      await call('bash_background', { command: `sleep ${index}` })
    }
    const blocked = await call('bash_background', { command: 'sleep 4' })

    expect(blocked.isError).toBe(true)
    expect(blocked.text).toContain('JOB_LIMIT_REACHED')
  })
})
