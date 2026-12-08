import { describe, expect, it } from 'vitest'
import {
  appendShellTranscript,
  emptyShellTranscript,
  SHELL_TRANSCRIPT_LIMIT,
} from './shell'

describe('appendShellTranscript', () => {
  it('appends chunks and keeps the session id', () => {
    const next = appendShellTranscript(emptyShellTranscript('s1'), 'hello\n')
    expect(next).toEqual({ sessionId: 's1', output: 'hello\n', truncated: false })
  })

  it('keeps the newest output once the limit is exceeded', () => {
    const limit = 10
    const first = appendShellTranscript(emptyShellTranscript('s1'), '0123456789', limit)
    expect(first.truncated).toBe(false)

    const second = appendShellTranscript(first, 'abc', limit)
    expect(second.output).toBe('3456789abc')
    expect(second.truncated).toBe(true)
  })

  it('stays truncated after dropping older output', () => {
    const limit = 8
    const first = appendShellTranscript(emptyShellTranscript('s1'), 'aaaaaaaaaaaa', limit)
    expect(first.truncated).toBe(true)
    // 后续小片段不会把已丢过的事实抹掉。
    const second = appendShellTranscript(first, 'b', limit)
    expect(second.truncated).toBe(true)
    expect(second.output).toBe('aaaaaaab')
  })

  it('defaults to the shared limit', () => {
    const long = 'x'.repeat(SHELL_TRANSCRIPT_LIMIT + 50)
    const next = appendShellTranscript(emptyShellTranscript('s1'), long)
    expect(next.output.length).toBe(SHELL_TRANSCRIPT_LIMIT)
    expect(next.truncated).toBe(true)
  })
})
