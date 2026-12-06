import { describe, expect, it } from 'vitest'
import type { SessionInfo } from '@nioma/protocol'
import { compareByUpdatedAt, groupSessions, nestChildren } from './session-order'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0)

function session(patch: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    projectId: 'p1',
    mode: 'agent',
    title: patch.id,
    channelId: 'ch',
    modelId: 'm',
    status: 'idle',
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  }
}

describe('groupSessions', () => {
  it('最近组按活动时间倒序，同毫秒时按 id 稳定排序', () => {
    const groups = groupSessions(
      [
        session({ id: 'old', updatedAt: NOW - 2 * DAY }),
        session({ id: 'b', updatedAt: NOW - DAY }),
        session({ id: 'a', updatedAt: NOW - DAY }),
      ],
      { mode: 'agent', projectId: 'p1' },
      NOW,
    )

    expect(groups.recent.map((item) => item.id)).toEqual(['a', 'b', 'old'])
  })

  it('星标只是标记：不改变位置，也不进入单独的分组', () => {
    const groups = groupSessions(
      [
        session({ id: 'older-starred', starred: true, updatedAt: NOW - 2 * DAY }),
        session({ id: 'newer', updatedAt: NOW - DAY }),
      ],
      { mode: 'agent', projectId: 'p1' },
      NOW,
    )

    expect(groups.recent.map((item) => item.id)).toEqual(['newer', 'older-starred'])
    expect(groups.archived).toHaveLength(0)
  })

  it('星标不会让 30 天前的会话逃过归档规则', () => {
    const groups = groupSessions(
      [session({ id: 'starred-old', starred: true, updatedAt: NOW - 40 * DAY })],
      { mode: 'agent', projectId: 'p1' },
      NOW,
    )

    expect(groups.recent).toHaveLength(0)
    expect(groups.archived.map((item) => item.id)).toEqual(['starred-old'])
  })

  it('归档组按时间倒序，手动归档优先', () => {
    const groups = groupSessions(
      [
        session({ id: 'arch-old', updatedAt: NOW - 60 * DAY }),
        session({ id: 'arch-new', updatedAt: NOW - 40 * DAY }),
        session({ id: 'manual-archive', archived: true }),
        session({ id: 'live' }),
      ],
      { mode: 'agent', projectId: 'p1' },
      NOW,
    )

    expect(groups.archived.map((item) => item.id)).toEqual([
      'manual-archive',
      'arch-new',
      'arch-old',
    ])
    expect(groups.recent.map((item) => item.id)).toEqual(['live'])
  })

  it('agent / chat 作用域互不串', () => {
    const groups = groupSessions(
      [
        session({ id: 'agent-1' }),
        session({ id: 'chat', mode: 'chat', projectId: '' }),
        session({ id: 'other-project', projectId: 'p2' }),
      ],
      { mode: 'agent', projectId: 'p1' },
      NOW,
    )

    expect(groups.visible.map((item) => item.id)).toEqual(['agent-1'])

    const chatGroups = groupSessions(
      [session({ id: 'chat', mode: 'chat', projectId: '' })],
      { mode: 'chat', projectId: null },
      NOW,
    )
    expect(chatGroups.recent.map((item) => item.id)).toEqual(['chat'])
  })

  it('60 天前但手动取消归档过的会话留在最近组', () => {
    const groups = groupSessions(
      [session({ id: 'kept', archived: false, updatedAt: NOW - 60 * DAY })],
      { mode: 'agent', projectId: 'p1' },
      NOW,
    )

    expect(groups.recent.map((item) => item.id)).toEqual(['kept'])
    expect(groups.archived).toHaveLength(0)
  })
})

describe('compareByUpdatedAt', () => {
  it('最近活动在前，时间相同时按 id 兜底', () => {
    const older = session({ id: 'a', updatedAt: NOW - DAY })
    const newer = session({ id: 'b', updatedAt: NOW })
    expect(compareByUpdatedAt(older, newer)).toBeGreaterThan(0)

    const left = session({ id: 'a' })
    const right = session({ id: 'b' })
    expect(compareByUpdatedAt(left, right)).toBeLessThan(0)
    expect(compareByUpdatedAt(left, left)).toBe(0)
  })
})

describe('nestChildren', () => {
  it('把子会话排在它的主会话之后，即使子会话更新时间更晚', () => {
    const parent = session({ id: 'p', updatedAt: NOW - 2 * DAY })
    const child = session({
      id: 'c',
      updatedAt: NOW,
      parentSessionId: 'p',
      origin: 'child',
    })
    const other = session({ id: 'o', updatedAt: NOW - DAY })

    // 时间序里 child 会跑到最前面；嵌套后它必须紧跟主会话。
    expect(nestChildren([child, other, parent]).map((item) => item.id)).toEqual([
      'o',
      'p',
      'c',
    ])
  })

  it('分叉保持并列，不缩进成子会话', () => {
    const parent = session({ id: 'p', updatedAt: NOW - 2 * DAY })
    const fork = session({ id: 'f', updatedAt: NOW, parentSessionId: 'p', origin: 'fork' })

    // 分叉是并列关系：只可能被父会话带着往后挪，自己不能被塞到父会话下面。
    expect(nestChildren([parent, fork]).map((item) => item.id)).toEqual(['p', 'f'])
    expect(nestChildren([fork, parent]).map((item) => item.id)).toEqual(['f', 'p'])
  })

  it('主会话不在同一组时，子会话保留自己的位置', () => {
    const orphan = session({
      id: 'c',
      updatedAt: NOW,
      parentSessionId: 'elsewhere',
      origin: 'child',
    })

    expect(nestChildren([orphan]).map((item) => item.id)).toEqual(['c'])
  })
})
