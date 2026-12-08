// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionGrant } from '@nioma/protocol'
import { SessionGrants } from './SessionGrants'

/**
 * 本会话授权列表的骨架行为：有授权才出现入口，撤回后清单与入口同步收缩，
 * 但弹层本身不能因为“撤到 0 条”而被卸载——那是用户刚操作完最该看见结果的一刻。
 */

function grant(overrides: Partial<SessionGrant> = {}): SessionGrant {
  return {
    sessionId: 's1',
    signature: '["/work/project","pkill -f vite"]',
    kind: 'command',
    detail: 'pkill -f vite',
    cwd: '/work/project',
    ruleTitle: '按名称杀进程',
    grantedAt: Date.now() - 60_000,
    ...overrides,
  }
}

function stubBridge(initial: SessionGrant[]): {
  grants: ReturnType<typeof vi.fn>
  revokeGrant: ReturnType<typeof vi.fn>
} {
  let list = initial
  const grants = vi.fn(async () => list)
  const revokeGrant = vi.fn(async (_sessionId: string, signature: string) => {
    const before = list.length
    list = list.filter((item) => item.signature !== signature)
    return list.length < before
  })
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    value: { agent: { grants, revokeGrant } },
  })
  return { grants, revokeGrant }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SessionGrants', () => {
  it('stays hidden when the session has no grants', async () => {
    stubBridge([])
    render(<SessionGrants sessionId="s1" />)
    await waitFor(() => expect(window.nioma.agent.grants).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /查看本会话授权/ })).toBeNull()
  })

  it('lists grants and revokes one of them', async () => {
    const bridge = stubBridge([
      grant(),
      grant({
        signature: 'write-scope:/Users/me/Downloads',
        kind: 'write-scope',
        detail: '/Users/me/Downloads',
        ruleTitle: '写入授权目录之外',
      }),
    ])
    render(<SessionGrants sessionId="s1" />)

    const trigger = await screen.findByRole('button', { name: /查看本会话授权（2 条）/ })
    fireEvent.click(trigger)

    expect(screen.getByText('pkill -f vite')).toBeTruthy()
    expect(screen.getByText('/Users/me/Downloads')).toBeTruthy()

    fireEvent.click(screen.getAllByRole('button', { name: '撤回' })[0]!)

    await waitFor(() => expect(bridge.revokeGrant).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText('pkill -f vite')).toBeNull())
    // 还剩一条：入口计数跟着减，不再显示原数字。
    expect(screen.getByRole('button', { name: /查看本会话授权（1 条）/ })).toBeTruthy()
  })

  it('keeps the dialog open after the last grant is revoked', async () => {
    stubBridge([grant()])
    render(<SessionGrants sessionId="s1" />)

    fireEvent.click(await screen.findByRole('button', { name: /查看本会话授权（1 条）/ }))
    fireEvent.click(screen.getByRole('button', { name: '撤回' }))

    await waitFor(() => expect(screen.getByText('没有仍然生效的授权。之后的审批会重新询问。')).toBeTruthy())
    // 入口随授权数归零消失。
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /查看本会话授权/ })).toBeNull(),
    )
  })
})
