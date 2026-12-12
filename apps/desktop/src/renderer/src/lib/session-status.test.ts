import { describe, expect, it } from 'vitest'
import type { InteractionRequest } from '@nioma/protocol'
import { deriveSessionIndicators, interactionSessionId } from './session-status'
import type { ChatStatus } from '../atoms/chat-atoms'

function approval(sessionId: string): InteractionRequest {
  return {
    interactionId: `i-${sessionId}`,
    kind: 'approval',
    approval: {
      sessionId,
      runId: 'run',
      toolName: 'bash',
      command: 'rm -rf build',
      cwd: '/tmp',
      signature: 'sig',
      rule: { id: 'r1', title: '递归删除', reason: '删除目录' },
      preview: [],
      timeoutMs: 1000,
    },
  }
}

function askUser(sessionId: string): InteractionRequest {
  return {
    interactionId: `q-${sessionId}`,
    kind: 'ask_user',
    askUser: { sessionId, runId: 'run', questions: [], timeoutMs: 1000 },
  }
}

function chats(entries: Array<[string, ChatStatus]>): Map<string, { status: ChatStatus }> {
  return new Map(entries.map(([id, status]) => [id, { status }]))
}

describe('interactionSessionId', () => {
  it('reads the session from both interaction kinds', () => {
    expect(interactionSessionId(approval('s1'))).toBe('s1')
    expect(interactionSessionId(askUser('s2'))).toBe('s2')
  })
})

describe('deriveSessionIndicators', () => {
  it('returns an empty map when nothing is active', () => {
    const map = deriveSessionIndicators({ chats: chats([['s1', 'done']]), pending: [], unviewed: new Set() })
    expect(map.size).toBe(0)
  })

  it('marks running sessions, including background ones', () => {
    const map = deriveSessionIndicators({
      chats: chats([['s1', 'streaming'], ['s2', 'done']]),
      pending: [],
      unviewed: new Set(),
    })
    expect(map.get('s1')).toBe('running')
    expect(map.has('s2')).toBe(false)
  })

  it('lets a pending interaction outrank a running turn', () => {
    const map = deriveSessionIndicators({
      chats: chats([['s1', 'streaming']]),
      pending: [askUser('s1')],
      unviewed: new Set(),
    })
    expect(map.get('s1')).toBe('blocked')
  })

  it('shows blocked even when the chat cache is missing', () => {
    const map = deriveSessionIndicators({ chats: new Map(), pending: [approval('s9')], unviewed: new Set() })
    expect(map.get('s9')).toBe('blocked')
  })

  it('reports a failed turn ahead of an old unread mark', () => {
    const map = deriveSessionIndicators({
      chats: chats([['s1', 'failed']]),
      pending: [],
      unviewed: new Set(['s1']),
    })
    expect(map.get('s1')).toBe('failed')
  })

  it('treats an interrupted turn like a failure, because it needs a retry', () => {
    const map = deriveSessionIndicators({
      chats: chats([['s1', 'interrupted']]),
      pending: [],
      unviewed: new Set(),
    })
    expect(map.get('s1')).toBe('failed')
  })

  it('keeps unread marks for sessions absent from the cache', () => {
    const map = deriveSessionIndicators({ chats: new Map(), pending: [], unviewed: new Set(['s3']) })
    expect(map.get('s3')).toBe('completed')
  })

  it('does not report completed for a session that is streaming again', () => {
    const map = deriveSessionIndicators({
      chats: chats([['s1', 'streaming']]),
      pending: [],
      unviewed: new Set(['s1']),
    })
    expect(map.get('s1')).toBe('running')
  })

  it('treats stopped turns as idle unless already unread', () => {
    const map = deriveSessionIndicators({
      chats: chats([['s1', 'stopped']]),
      pending: [],
      unviewed: new Set(),
    })
    expect(map.has('s1')).toBe(false)
  })

  // 需求分析不走 run.finished，要靠自己的阶段上报才会亮。
  it('shows a blocked badge while an analysis plan waits for approval', () => {
    const map = deriveSessionIndicators({
      chats: new Map(),
      pending: [],
      unviewed: new Set(),
      analysis: new Map([
        ['a1', 'awaiting_approval' as const],
        // 验收同样是「等你」：执行完了但还没确认不能算完成。
        ['a2', 'verifying' as const],
      ]),
    })
    expect(map.get('a1')).toBe('blocked')
    expect(map.get('a2')).toBe('blocked')
  })

  it('reports failed and completed analysis sessions', () => {
    const map = deriveSessionIndicators({
      chats: new Map(),
      pending: [],
      unviewed: new Set(),
      analysis: new Map([
        ['a1', 'failed' as const],
        ['a2', 'completed' as const],
      ]),
    })
    expect(map.get('a1')).toBe('failed')
    expect(map.get('a2')).toBe('completed')
  })

  it('lets a pending interaction outrank an analysis badge', () => {
    const map = deriveSessionIndicators({
      chats: new Map(),
      pending: [approval('a1')],
      unviewed: new Set(),
      analysis: new Map([['a1', 'completed' as const]]),
    })
    expect(map.get('a1')).toBe('blocked')
  })
})
