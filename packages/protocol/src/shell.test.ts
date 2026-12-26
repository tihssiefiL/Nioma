import { describe, expect, it } from 'vitest'
import {
  appendShellOutput,
  beginShellCommand,
  emptyShellHistory,
  endShellCommand,
  SHELL_COMMAND_OUTPUT_LIMIT,
  type ShellCommandEntry,
  type ShellHistory,
} from './shell'

function start(history: ShellHistory, command: string, at = 1): ShellHistory {
  return beginShellCommand(history, {
    id: `c-${history.nextSeq}`,
    command,
    source: 'bash',
    startedAt: at,
  }).history
}

describe('beginShellCommand', () => {
  it('numbers commands in execution order and marks the newest as running', () => {
    const first = beginShellCommand(emptyShellHistory('s1'), {
      id: 'c1',
      command: 'ls',
      source: 'bash',
      startedAt: 100,
    })

    expect(first.dropped).toBe(0)
    expect(first.entry).toMatchObject({ seq: 1, status: 'running', output: '' })
    expect(first.history.nextSeq).toBe(2)

    const second = beginShellCommand(first.history, {
      id: 'c2',
      command: 'pwd',
      source: 'shell',
      startedAt: 200,
    })
    expect(second.entry.seq).toBe(2)
    expect(second.history.entries.map((entry) => entry.command)).toEqual(['ls', 'pwd'])
  })

  it('drops the oldest records over the count limit and keeps numbering', () => {
    let history = emptyShellHistory('s1')
    for (let index = 0; index < 3; index += 1) history = start(history, `cmd-${index}`)

    const next = beginShellCommand(
      history,
      { id: 'c4', command: 'cmd-3', source: 'bash', startedAt: 4 },
      { commands: 2 },
    )

    expect(next.dropped).toBe(2)
    expect(next.history.entries.map((entry) => entry.seq)).toEqual([3, 4])
    expect(next.history.truncated).toBe(true)
    expect(next.history.nextSeq).toBe(5)
  })

  it('drops old records to respect the total character budget', () => {
    let history = emptyShellHistory('s1')
    const first = beginShellCommand(history, {
      id: 'c1',
      command: 'a',
      source: 'bash',
      startedAt: 1,
    })
    history = {
      ...first.history,
      entries: [appendShellOutput(first.entry, 'x'.repeat(100))],
    }

    const next = beginShellCommand(
      history,
      { id: 'c2', command: 'b', source: 'bash', startedAt: 2 },
      { chars: 100 },
    )
    expect(next.dropped).toBe(1)
    expect(next.history.entries.map((entry) => entry.id)).toEqual(['c2'])
    expect(next.history.truncated).toBe(true)
    // 只丢旧记录，当前这条无论多大都留着。
    expect(next.history.entries[0]?.seq).toBe(2)
  })
})

describe('appendShellOutput', () => {
  it('appends chunks in order', () => {
    const entry: ShellCommandEntry = {
      id: 'c1',
      seq: 1,
      command: 'ls',
      source: 'bash',
      status: 'running',
      startedAt: 1,
      output: '',
      outputTruncated: false,
    }
    const next = appendShellOutput(appendShellOutput(entry, 'a\n'), 'b\n')
    expect(next.output).toBe('a\nb\n')
    expect(next.lastOutputAt).toBeTypeOf('number')
    expect(next.outputTruncated).toBe(false)
  })

  it('keeps the tail once the per-command limit is exceeded', () => {
    const entry: ShellCommandEntry = {
      id: 'c1',
      seq: 1,
      command: 'ls',
      source: 'bash',
      status: 'running',
      startedAt: 1,
      output: '0123456789',
      outputTruncated: false,
    }
    const next = appendShellOutput(entry, 'abc', 10)
    expect(next.output).toBe('3456789abc')
    expect(next.outputTruncated).toBe(true)

    // 后续片段不会把「已丢过前面」的事实抹掉。
    expect(appendShellOutput(next, 'd', 10).outputTruncated).toBe(true)
  })

  it('defaults to the shared per-command limit', () => {
    const entry: ShellCommandEntry = {
      id: 'c1',
      seq: 1,
      command: 'ls',
      source: 'bash',
      status: 'running',
      startedAt: 1,
      output: '',
      outputTruncated: false,
    }
    const next = appendShellOutput(entry, 'x'.repeat(SHELL_COMMAND_OUTPUT_LIMIT + 50))
    expect(next.output.length).toBe(SHELL_COMMAND_OUTPUT_LIMIT)
    expect(next.outputTruncated).toBe(true)
  })
})

describe('endShellCommand', () => {
  it('settles the matching record only', () => {
    let history = start(start(emptyShellHistory('s1'), 'ls'), 'pwd')
    const settled = endShellCommand(history, 'c-1', {
      status: 'ok',
      exitCode: 0,
      endedAt: 50,
    })

    expect(settled?.entry).toMatchObject({ id: 'c-1', status: 'ok', exitCode: 0, endedAt: 50 })
    expect(settled?.history.entries[1]?.status).toBe('running')
    // 不可变：原历史不被改写。
    expect(history.entries[0]?.status).toBe('running')

    history = settled?.history ?? history
    expect(endShellCommand(history, 'missing', { status: 'ok', exitCode: 0, endedAt: 1 })).toBeNull()
  })

  it('records failures and timeouts with their exit code', () => {
    const history = start(emptyShellHistory('s1'), 'exit 2')
    const failed = endShellCommand(history, 'c-1', {
      status: 'failed',
      exitCode: 2,
      endedAt: 9,
      cwd: '/tmp/demo',
    })
    expect(failed?.entry).toMatchObject({
      status: 'failed',
      exitCode: 2,
      cwd: '/tmp/demo',
    })
  })
})
