import { describe, expect, it } from 'vitest'
import type { SessionInfo } from '@nioma/protocol'
import {
  compareByUpdatedAt,
  countChildrenByParent,
  groupSessions,
  nestChildren,
  parentsWithBusyChildren,
  sessionInScope,
  visibleSessionRows,
} from './session-order'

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

  describe('子会话跟随父会话归档', () => {
    const child = (patch: Partial<SessionInfo> & { id: string }) =>
      session({ origin: 'child', parentSessionId: 'p', ...patch })

    it('父会话手动归档时，没有自己标记的子会话一起进归档组', () => {
      const groups = groupSessions(
        [
          session({ id: 'p', archived: true, updatedAt: NOW }),
          // 子会话更新时间更晚，按时间为判会留在最近组；跟随父会话才正确。
          child({ id: 'c', updatedAt: NOW }),
        ],
        { mode: 'agent', projectId: 'p1' },
        NOW,
      )

      expect(groups.recent).toHaveLength(0)
      expect(groups.archived.map((item) => item.id)).toEqual(['p', 'c'])
    })

    it('取消归档父会话后子会话跟着回到最近组', () => {
      const groups = groupSessions(
        [
          session({ id: 'p', archived: false, updatedAt: NOW - 40 * DAY }),
          child({ id: 'c', updatedAt: NOW - 40 * DAY }),
        ],
        { mode: 'agent', projectId: 'p1' },
        NOW,
      )

      // 子会话自己已超过 30 天，但父会话被明确取消归档，于是一起回来。
      expect(groups.recent.map((item) => item.id)).toEqual(['p', 'c'])
      expect(groups.archived).toHaveLength(0)
    })

    it('明确归档过的子会话不被父会话的取消归档带走', () => {
      const groups = groupSessions(
        [session({ id: 'p', archived: false }), child({ id: 'c', archived: true })],
        { mode: 'agent', projectId: 'p1' },
        NOW,
      )

      expect(groups.recent.map((item) => item.id)).toEqual(['p'])
      expect(groups.archived.map((item) => item.id)).toEqual(['c'])
    })

    it('父会话按 30 天规则自动归档时子会话也跟随', () => {
      const groups = groupSessions(
        [
          session({ id: 'p', updatedAt: NOW - 40 * DAY }),
          // 子会话刚跑完、时间很新，但父会话已归入归档组，它不该单独漂在最近列表。
          child({ id: 'c', updatedAt: NOW }),
        ],
        { mode: 'agent', projectId: 'p1' },
        NOW,
      )

      expect(groups.recent).toHaveLength(0)
      expect(groups.archived.map((item) => item.id)).toEqual(['p', 'c'])
    })

    it('分叉是平级会话，不跟随父会话的归档', () => {
      const groups = groupSessions(
        [
          session({ id: 'p', archived: true }),
          session({ id: 'f', origin: 'fork', parentSessionId: 'p', updatedAt: NOW }),
        ],
        { mode: 'agent', projectId: 'p1' },
        NOW,
      )

      expect(groups.recent.map((item) => item.id)).toEqual(['f'])
      expect(groups.archived.map((item) => item.id)).toEqual(['p'])
    })

    it('父会话不在当前可见范围时子会话按自己的时间判断', () => {
      const groups = groupSessions(
        [
          // 父会话属于另一个项目：不在本次列表里，无从跟随。
          session({ id: 'p', projectId: 'p2', archived: true }),
          child({ id: 'c', updatedAt: NOW }),
        ],
        { mode: 'agent', projectId: 'p1' },
        NOW,
      )

      expect(groups.recent.map((item) => item.id)).toEqual(['c'])
    })
  })
})

describe('通用助手作用域', () => {
  it('Agent 作用域只列当前项目会话，通用会话和旧 chat 都不串入', () => {
    const groups = groupSessions(
      [
        session({ id: 'general', scope: 'general', projectId: '' }),
        session({ id: 'mine', scope: 'project' }),
        session({ id: 'theirs', scope: 'project', projectId: 'p2' }),
        session({ id: 'legacy-chat', mode: 'chat', projectId: '' }),
      ],
      { mode: 'agent', projectId: 'p1' },
      NOW,
    )

    expect(groups.visible.map((item) => item.id)).toEqual(['mine'])
  })

  it('Chat 作用域列出所有 general 会话：通用助手与旧 chat 并列', () => {
    const groups = groupSessions(
      [
        session({ id: 'general', scope: 'general', projectId: '' }),
        session({ id: 'mine', scope: 'project' }),
        session({ id: 'theirs', scope: 'project', projectId: 'p2' }),
        session({ id: 'legacy-chat', mode: 'chat', projectId: '' }),
      ],
      { mode: 'chat', projectId: null },
      NOW,
    )

    expect(groups.visible.map((item) => item.id).sort()).toEqual(['general', 'legacy-chat'])
  })

  it('旧 chat 会话只在 Chat 作用域可见', () => {
    const chat = session({ id: 'chat', mode: 'chat', projectId: '' })
    expect(sessionInScope(chat, { mode: 'chat', projectId: null })).toBe(true)
    expect(sessionInScope(chat, { mode: 'agent', projectId: 'p1' })).toBe(false)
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

describe('visibleSessionRows', () => {
  const parent = session({ id: 'p' })
  const parent2 = session({ id: 'q' })
  const childA = session({ id: 'a', parentSessionId: 'p', origin: 'child' })
  const childB = session({ id: 'b', parentSessionId: 'p', origin: 'child' })
  const childC = session({ id: 'qc', parentSessionId: 'q', origin: 'child' })

  it('默认收起子会话：没人展开过就只留父行', () => {
    const rows = visibleSessionRows([parent, childA, childB], new Set())
    expect(rows.map((item) => item.id)).toEqual(['p'])
  })

  it('展开某个父会话后它的子会话出现，其它父会话不受影响', () => {
    const rows = visibleSessionRows([parent, childA, childB, parent2, childC], new Set(['p']))
    expect(rows.map((item) => item.id)).toEqual(['p', 'a', 'b', 'q'])
  })

  it('正在查看的子会话不会被收起藏掉', () => {
    // 否则用户点着它、列表却把它藏了，看起来像会话丢了。
    const rows = visibleSessionRows([parent, childA, childB], new Set(), 'b')
    expect(rows.map((item) => item.id)).toEqual(['p', 'b'])
  })

  it('分叉不跟着收起：它是平级会话，不是子会话', () => {
    const fork = session({ id: 'f', parentSessionId: 'p', origin: 'fork' })
    expect(visibleSessionRows([parent, fork, childA], new Set()).map((item) => item.id)).toEqual([
      'p',
      'f',
    ])
  })

  it('没有子会话的会话不受折叠影响', () => {
    const lonely = session({ id: 'x' })
    expect(visibleSessionRows([lonely], new Set()).map((item) => item.id)).toEqual(['x'])
  })
})

describe('countChildrenByParent', () => {
  it('只数直接子会话，分叉不计入', () => {
    const list = [
      session({ id: 'p' }),
      session({ id: 'a', parentSessionId: 'p', origin: 'child' }),
      session({ id: 'b', parentSessionId: 'p', origin: 'child' }),
      session({ id: 'f', parentSessionId: 'p', origin: 'fork' }),
    ]
    expect(countChildrenByParent(list).get('p')).toBe(2)
    expect(countChildrenByParent(list).has('a')).toBe(false)
  })
})

describe('parentsWithBusyChildren', () => {
  // 咨询 / 派发都跑在子会话里，父会话那阵子甚至还没有 run；侧栏据此自动展开，
  // 否则父会话看起来什么都没发生。
  it('只在子会话忙时报出它的父会话', () => {
    const list = [
      session({ id: 'p' }),
      session({ id: 'busy', parentSessionId: 'p', origin: 'child' }),
      session({ id: 'idle', parentSessionId: 'p', origin: 'child' }),
      session({ id: 'q' }),
      session({ id: 'fork', parentSessionId: 'q', origin: 'fork' }),
    ]
    const parents = parentsWithBusyChildren(list, (id) => id === 'busy' || id === 'fork')
    expect([...parents]).toEqual(['p'])
  })

  it('没有在跑的子会话时什么都不报', () => {
    const list = [
      session({ id: 'p' }),
      session({ id: 'c', parentSessionId: 'p', origin: 'child' }),
    ]
    expect(parentsWithBusyChildren(list, () => false).size).toBe(0)
  })
})
