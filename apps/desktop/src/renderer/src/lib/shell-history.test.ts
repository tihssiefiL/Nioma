import { describe, expect, it } from 'vitest'
import { emptyShellHistory, type ShellCommandEntry, type ShellHistory } from '@nioma/protocol'
import {
  applyShellPush,
  formatShellDuration,
  isShellErrorLine,
  QUOTE_MAX_LINES,
  shellHistoryText,
  shellRecordQuote,
  shellRecordSummary,
  shellRecordText,
  shellStatusLabel,
} from './shell-history'

function entry(overrides: Partial<ShellCommandEntry> = {}): ShellCommandEntry {
  return {
    id: 'c1',
    seq: 1,
    command: 'npm test',
    source: 'bash',
    status: 'ok',
    startedAt: 1_000,
    endedAt: 1_500,
    exitCode: 0,
    output: 'ok\n',
    outputTruncated: false,
    ...overrides,
  }
}

describe('applyShellPush', () => {
  it('appends a started command and honours the dropped count', () => {
    const history: ShellHistory = {
      ...emptyShellHistory('s1'),
      entries: [entry({ id: 'old' })],
      nextSeq: 2,
    }
    const next = applyShellPush(history, {
      sessionId: 's1',
      kind: 'start',
      entry: entry({ id: 'new', seq: 2 }),
      dropped: 1,
    })
    expect(next.entries.map((item) => item.id)).toEqual(['new'])
    expect(next.truncated).toBe(true)
  })

  it('appends chunks to the matching record only', () => {
    const history: ShellHistory = {
      ...emptyShellHistory('s1'),
      entries: [entry({ id: 'a', output: '' }), entry({ id: 'b', output: '' })],
    }
    const next = applyShellPush(history, {
      sessionId: 's1',
      kind: 'chunk',
      id: 'b',
      chunk: 'line\n',
      outputTruncated: false,
    })
    expect(next.entries[0]?.output).toBe('')
    expect(next.entries[1]?.output).toBe('line\n')
  })

  it('replaces the record with the settled snapshot on end', () => {
    const history: ShellHistory = {
      ...emptyShellHistory('s1'),
      entries: [entry({ id: 'a', status: 'running', output: 'partial' })],
    }
    const settled = entry({ id: 'a', status: 'failed', exitCode: 2, output: 'partial\nboom\n' })
    const next = applyShellPush(history, { sessionId: 's1', kind: 'end', entry: settled })
    expect(next.entries[0]).toEqual(settled)
  })
})

describe('shellStatusLabel / formatShellDuration', () => {
  it('explains why a failed command failed', () => {
    expect(shellStatusLabel(entry({ status: 'failed', exitCode: 2 }))).toBe('失败 · 退出码 2')
    expect(shellStatusLabel(entry({ status: 'timeout' }))).toBe('超时')
    expect(shellStatusLabel(entry({ status: 'running' }))).toBe('执行中')
  })

  it('formats sub-second, second and minute spans', () => {
    expect(formatShellDuration(0, 420)).toBe('420ms')
    expect(formatShellDuration(0, 1_240)).toBe('1.2s')
    expect(formatShellDuration(0, 62_000)).toBe('1m02s')
    expect(formatShellDuration(0)).toBe('')
  })

  it('summarises source, status and duration', () => {
    expect(shellRecordSummary(entry())).toBe('bash · 成功 · 500ms')
    expect(shellRecordSummary(entry({ source: 'shell' }))).toBe('持久 shell · 成功 · 500ms')
  })
})

describe('record text', () => {
  it('copies one record as command plus output', () => {
    expect(shellRecordText(entry())).toBe('#1 bash · 成功 · 500ms\n$ npm test\nok')
  })

  it('notes when earlier output was dropped', () => {
    const text = shellRecordText(entry({ outputTruncated: true }))
    expect(text).toContain('[更早的输出已超出保留上限]')
  })

  it('quotes a record as a markdown block and keeps only the tail', () => {
    const long = Array.from({ length: QUOTE_MAX_LINES + 5 }, (_, index) => `line-${index}`).join('\n')
    const quote = shellRecordQuote(entry({ output: long, outputTruncated: true }))
    const lines = quote.split('\n')

    expect(lines[0]).toBe('> 执行记录 #1 · bash · 成功 · 500ms')
    expect(lines[1]).toBe('> $ npm test')
    expect(quote).toContain('> …（只带出末尾一段输出）')
    expect(quote).toContain('> …（更早的输出已超出保留上限）')
    // 头部两行 + 提示两行 + 保留行数不超过上限。
    expect(lines.length).toBeLessThanOrEqual(2 + 2 + QUOTE_MAX_LINES)
    expect(quote).toContain(`line-${QUOTE_MAX_LINES + 4}`)
    expect(quote).not.toContain('line-0\n')
  })

  it('says plainly when a record has no output', () => {
    expect(shellRecordQuote(entry({ output: '' }))).toContain('>（没有输出）')
  })

  it('joins all records in execution order', () => {
    const text = shellHistoryText([
      entry({ id: 'a', seq: 1, command: 'ls' }),
      entry({ id: 'b', seq: 2, command: 'pwd', output: '/tmp' }),
    ])
    expect(text.indexOf('#1')).toBeLessThan(text.indexOf('#2'))
  })
})

describe('isShellErrorLine', () => {
  it('flags explicit failure markers', () => {
    expect(isShellErrorLine('npm ERR! code ELIFECYCLE')).toBe(true)
    expect(isShellErrorLine('src/app.ts(3,7): error TS2322: Type mismatch')).toBe(true)
    expect(isShellErrorLine('✗ login')).toBe(true)
    expect(isShellErrorLine('bash: foo: command not found')).toBe(true)
  })

  it('leaves ordinary text alone', () => {
    expect(isShellErrorLine('0 errors, 3 files checked')).toBe(false)
    expect(isShellErrorLine('error handling added')).toBe(false)
    expect(isShellErrorLine('a.txt')).toBe(false)
  })
})
