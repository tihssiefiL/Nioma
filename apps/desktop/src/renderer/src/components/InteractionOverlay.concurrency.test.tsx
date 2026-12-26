// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type {
  ApprovalPayload,
  AskUserPayload,
  InteractionActivationResult,
  InteractionRequest,
  InteractionTiming,
  PlanPayload,
  ProjectInfo,
  SessionInfo,
} from '@nioma/protocol'
import {
  addInteraction,
  applyInteractionTimings,
  interactionTimingsAtom,
  mergeInteractions,
  pendingInteractionsAtom,
  removeInteraction,
} from '../atoms/interaction-atoms'
import { projectsAtom } from '../atoms/project-atoms'
import { sessionsAtom } from '../atoms/session-atoms'
import { clearInteractionDrafts } from '../lib/interaction-drafts'
import { clearInteractionSubmits } from '../lib/interaction-submit'
import { INTERACTION_SWITCH_GUARD_MS, InteractionOverlay } from './InteractionOverlay'

const store = getDefaultStore()

function planRequest(
  interactionId: string,
  sessionId: string,
  goal: string,
  timeoutMs = 60_000,
): Extract<InteractionRequest, { kind: 'plan' }> {
  const payload: PlanPayload = {
    sessionId,
    runId: `run-${sessionId}`,
    goal,
    steps: [`${goal}：步骤一`, `${goal}：步骤二`],
    scope: ['src/app.ts'],
    verification: ['bun test'],
    timeoutMs,
  }
  return { interactionId, kind: 'plan', plan: payload }
}

function approvalRequest(
  interactionId: string,
  sessionId: string,
  timeoutMs = 120_000,
): Extract<InteractionRequest, { kind: 'approval' }> {
  const payload: ApprovalPayload = {
    sessionId,
    runId: `run-${sessionId}`,
    toolName: 'bash',
    command: `rm -rf build/${sessionId}`,
    cwd: `/work/${sessionId}`,
    signature: `rm:${sessionId}`,
    rule: { id: 'rm', title: '递归删除', reason: '会删除目录。' },
    preview: ['删除 build 目录'],
    timeoutMs,
  }
  return { interactionId, kind: 'approval', approval: payload }
}

function askRequest(
  interactionId: string,
  sessionId: string,
  timeoutMs = 120_000,
): Extract<InteractionRequest, { kind: 'ask_user' }> {
  const payload: AskUserPayload = {
    sessionId,
    runId: `run-${sessionId}`,
    questions: [
      {
        id: 'q1',
        header: '平台',
        question: '要发布到哪些平台？',
        options: [{ label: '桌面端' }, { label: '远程端' }],
      },
    ],
    timeoutMs,
  }
  return { interactionId, kind: 'ask_user', askUser: payload }
}

function seedSessions(): void {
  const sessions = [
    { id: 's-a', projectId: 'p-1', title: '修复并发审批' },
    { id: 's-b', projectId: 'p-2', title: '更新 README' },
    { id: 's-c', projectId: '', title: '通用对话' },
  ] as unknown as SessionInfo[]
  const projects = [
    { id: 'p-1', name: 'Nioma' },
    { id: 'p-2', name: '文档站' },
  ] as unknown as ProjectInfo[]
  store.set(sessionsAtom, sessions)
  store.set(projectsAtom, projects)
}

/**
 * 模拟主进程 broker 的计时端口：只为当前激活项跑表，其余冻结剩余时间，
 * 切回时从冻结值恢复（与 InteractionBroker.activate 同一语义）。
 */
function createTimingPort(initial: InteractionRequest[]) {
  const timeoutMs = new Map<string, number>()
  const remaining = new Map<string, number>()
  let activeId: string | null = null
  let deadline: number | null = null

  function register(request: InteractionRequest): void {
    const payload =
      request.kind === 'approval' ? request.approval : request.kind === 'plan' ? request.plan : request.askUser
    timeoutMs.set(request.interactionId, payload.timeoutMs)
    if (!remaining.has(request.interactionId)) {
      remaining.set(request.interactionId, payload.remainingMs ?? payload.timeoutMs)
    }
  }
  for (const request of initial) register(request)

  function snapshot(): InteractionActivationResult {
    const now = Date.now()
    const timings: InteractionTiming[] = [...remaining.keys()].map((id) => {
      const active = id === activeId
      return {
        interactionId: id,
        active,
        ...(active && deadline !== null ? { expiresAt: deadline } : {}),
        remainingMs: active && deadline !== null ? Math.max(0, deadline - now) : (remaining.get(id) ?? 0),
        timeoutMs: timeoutMs.get(id) ?? 0,
      }
    })
    return { activeId, timings }
  }

  function freeze(): void {
    if (activeId !== null && deadline !== null) {
      remaining.set(activeId, Math.max(0, deadline - Date.now()))
      deadline = null
    }
  }

  const activate = vi.fn(async (interactionId: string): Promise<InteractionActivationResult> => {
    if (remaining.has(interactionId)) {
      if (activeId !== interactionId) {
        freeze()
        activeId = interactionId
        deadline = Date.now() + (remaining.get(interactionId) ?? 0)
      } else if (deadline === null) {
        deadline = Date.now() + (remaining.get(interactionId) ?? 0)
      }
    }
    return snapshot()
  })

  return { activate, register, snapshot }
}

function installAgent(options: {
  activate?: (id: string) => Promise<InteractionActivationResult>
  respond?: (id: string, payload: unknown) => Promise<boolean>
} = {}) {
  const respond = vi.fn(options.respond ?? (async () => true))
  const activate = vi.fn(options.activate ?? (async () => ({ activeId: null, timings: [] })))
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    value: { agent: { respond, activate } },
  })
  return { respond, activate }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
  seedSessions()
})

afterEach(() => {
  cleanup()
  store.set(pendingInteractionsAtom, [])
  store.set(interactionTimingsAtom, {})
  clearInteractionDrafts()
  clearInteractionSubmits()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('多会话审批队列体验', () => {
  it('展示项目/会话归属与待处理数量，切换时保留各自反馈与剩余时间', async () => {
    const a = planRequest('plan-a', 's-a', 'A 会话的方案', 60_000)
    const b = planRequest('plan-b', 's-b', 'B 会话的方案', 30_000)
    const port = createTimingPort([a, b])
    const { respond } = installAgent({ activate: port.activate })
    store.set(pendingInteractionsAtom, [a, b])
    render(<InteractionOverlay />)
    await flush()

    expect(screen.getByText(/待处理 1\/2/)).toBeTruthy()
    expect(screen.getByText(/项目「Nioma」/)).toBeTruthy()
    expect(screen.getByText(/会话「修复并发审批」/)).toBeTruthy()
    expect(port.activate).toHaveBeenCalledWith('plan-a')
    // 首次正常展示：决策按钮立即可用，没有防误触延时。
    expect(screen.getByRole('button', { name: '批准执行' })).not.toHaveProperty('disabled', true)
    expect((screen.getByRole('button', { name: '批准执行' }) as HTMLButtonElement).disabled).toBe(false)
    // 激活后按权威截止时间倒计时。
    expect(screen.getByText(/1:00 后自动不批准/)).toBeTruthy()
    await advance(5_000)
    expect(screen.getByText(/0:55 后自动不批准/)).toBeTruthy()
    // 排队项在切换面板里显示完整的剩余预算（未消耗）。
    expect(screen.getByRole('tab', { name: /更新 README/ }).textContent).toMatch(/0:30/)

    const feedback = screen.getByPlaceholderText(/不要动配置文件/) as HTMLInputElement
    fireEvent.change(feedback, { target: { value: 'A 的调整意见' } })

    // 切到 B：不消耗 A 的剩余时间，B 从自己的完整预算开始。
    fireEvent.click(screen.getByRole('tab', { name: /更新 README/ }))
    await flush()
    expect(screen.getByText(/待处理 2\/2/)).toBeTruthy()
    expect(screen.getByText(/项目「文档站」/)).toBeTruthy()
    expect(screen.getByText(/会话「更新 README」/)).toBeTruthy()
    expect(port.activate).toHaveBeenCalledWith('plan-b')
    expect((screen.getByPlaceholderText(/不要动配置文件/) as HTMLInputElement).value).toBe('')
    expect(screen.getByText(/0:30 后自动不批准/)).toBeTruthy()
    expect(screen.getByRole('tab', { name: /修复并发审批/ }).textContent).toMatch(/0:55/)

    fireEvent.change(screen.getByPlaceholderText(/不要动配置文件/), {
      target: { value: 'B 的调整意见' },
    })
    await advance(4_000)
    expect(screen.getByText(/0:26 后自动不批准/)).toBeTruthy()

    // 切回 A：反馈文本与冻结的剩余时间都恢复，且从剩余值继续走表。
    fireEvent.click(screen.getByRole('tab', { name: /修复并发审批/ }))
    await flush()
    expect((screen.getByPlaceholderText(/不要动配置文件/) as HTMLInputElement).value).toBe(
      'A 的调整意见',
    )
    expect(screen.getByText(/0:55 后自动不批准/)).toBeTruthy()
    await advance(1_000)
    expect(screen.getByText(/0:54 后自动不批准/)).toBeTruthy()

    // 再切回 B：B 的输入与剩余（26 秒）仍在，没有被重置成 30 秒。
    fireEvent.click(screen.getByRole('tab', { name: /更新 README/ }))
    await flush()
    expect((screen.getByPlaceholderText(/不要动配置文件/) as HTMLInputElement).value).toBe(
      'B 的调整意见',
    )
    expect(screen.getByText(/0:26 后自动不批准/)).toBeTruthy()
    expect(respond).not.toHaveBeenCalled()
  })

  it('新请求到达不会抢占用户正在阅读的方案', async () => {
    const a = planRequest('plan-a', 's-a', 'A 会话的方案')
    const b = planRequest('plan-b', 's-b', 'B 会话的方案')
    const port = createTimingPort([a, b])
    installAgent({ activate: port.activate })
    store.set(pendingInteractionsAtom, [a])
    render(<InteractionOverlay />)
    await flush()

    fireEvent.change(screen.getByPlaceholderText(/不要动配置文件/), {
      target: { value: '还在读 A' },
    })
    act(() => {
      addInteraction(b)
    })
    await flush()

    // 当前展示仍是 A，输入未丢，B 只是出现在待处理队列里。
    expect(screen.getByText('A 会话的方案', { selector: '.interaction-reason' })).toBeTruthy()
    expect(screen.getByText(/待处理 1\/2/)).toBeTruthy()
    expect((screen.getByPlaceholderText(/不要动配置文件/) as HTMLInputElement).value).toBe(
      '还在读 A',
    )
    expect(port.activate).not.toHaveBeenCalledWith('plan-b')
  })

  it('上一条结束、下一条展示时 400ms 内禁用全部决策按钮（审批/方案/提问）', async () => {
    // 方案 → 审批 切换
    const plan = planRequest('plan-a', 's-a', 'A 会话的方案')
    const approval = approvalRequest('approval-b', 's-b')
    const ask = askRequest('ask-c', 's-c')
    const port = createTimingPort([plan, approval, ask])
    installAgent({ activate: port.activate })
    store.set(pendingInteractionsAtom, [plan, approval, ask])
    render(<InteractionOverlay />)
    await flush()

    // 首次展示：无延时。
    expect((screen.getByRole('button', { name: '批准执行' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // A 被远程处理 / 取消：B 顶上，立刻处于防误触窗口。
    act(() => {
      removeInteraction('plan-a')
    })
    await flush()
    expect(screen.getByText(/待处理 1\/2/)).toBeTruthy()
    expect(screen.getByText(/需要你的确认/)).toBeTruthy()
    for (const name of [/拒绝/, /本会话允许相同命令/, /仅本次允许/]) {
      expect(
        (screen.getByRole('button', { name }) as HTMLButtonElement).disabled,
        `approval button ${name}`,
      ).toBe(true)
    }
    await advance(INTERACTION_SWITCH_GUARD_MS - 1)
    expect((screen.getByRole('button', { name: '仅本次允许' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
    await advance(1)
    expect((screen.getByRole('button', { name: '仅本次允许' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // 切到提问弹层：提交/跳过类决策按钮同样受 400ms 保护。
    fireEvent.click(screen.getByRole('tab', { name: /通用对话/ }))
    await flush()
    for (const name of ['全部跳过', '提交回答']) {
      expect(
        (screen.getByRole('button', { name }) as HTMLButtonElement).disabled,
        `ask button ${name}`,
      ).toBe(true)
    }
    await advance(INTERACTION_SWITCH_GUARD_MS)
    expect((screen.getByRole('button', { name: '全部跳过' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('快速双击批准或拒绝不会处理下一条请求', async () => {
    const a = planRequest('plan-a', 's-a', 'A 会话的方案')
    const b = approvalRequest('approval-b', 's-b')
    const port = createTimingPort([a, b])
    const { respond } = installAgent({ activate: port.activate })
    store.set(pendingInteractionsAtom, [a, b])
    render(<InteractionOverlay />)
    await flush()

    const approve = screen.getByRole('button', { name: '批准执行' })
    // 连续触发两次（鼠标双击 / 键盘连发 / 异步 IPC 重入都在此列）。
    act(() => {
      fireEvent.click(approve)
      fireEvent.click(approve)
      fireEvent.click(approve)
    })
    await flush()
    expect(respond).toHaveBeenCalledTimes(1)
    expect(respond).toHaveBeenCalledWith('plan-a', { decision: 'approve', feedback: undefined })

    // 下一条已经展示，但处于 400ms 防误触窗口：再次快速点击不会误处理 B。
    expect(screen.getByText(/需要你的确认/)).toBeTruthy()
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
      fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }))
    })
    await flush()
    expect(respond).toHaveBeenCalledTimes(1)

    await advance(INTERACTION_SWITCH_GUARD_MS)
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    await flush()
    expect(respond).toHaveBeenCalledTimes(2)
    expect(respond).toHaveBeenLastCalledWith('approval-b', {
      decision: 'deny',
      feedback: undefined,
    })
  })

  it('同一请求并发提交两次只生效一次（异步 IPC 在途）', async () => {
    const a = planRequest('plan-a', 's-a', 'A 会话的方案')
    const port = createTimingPort([a])
    let resolveReply: (value: boolean) => void = () => undefined
    const pendingReply = new Promise<boolean>((resolve) => {
      resolveReply = resolve
    })
    const { respond } = installAgent({
      activate: port.activate,
      respond: () => pendingReply,
    })
    store.set(pendingInteractionsAtom, [a])
    render(<InteractionOverlay />)
    await flush()

    const reject = screen.getByRole('button', { name: '调整后重来' })
    act(() => {
      fireEvent.click(reject)
      fireEvent.click(reject)
    })
    await flush()
    await flush()
    expect(respond).toHaveBeenCalledTimes(1)
    expect(respond).toHaveBeenCalledWith('plan-a', {
      decision: 'reject',
      feedback: undefined,
    })

    await act(async () => {
      resolveReply(true)
      await Promise.resolve()
    })
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    // 结算后重复提交仍被主进程/模块闸门挡住，不会再次生效。
    expect(respond).toHaveBeenCalledTimes(1)
  })

  it('旧弹窗的异步回调不会修改新弹窗的状态或误删新请求', async () => {
    const a = planRequest('plan-a', 's-a', 'A 会话的方案')
    const b = planRequest('plan-b', 's-b', 'B 会话的方案')
    const port = createTimingPort([a, b])
    let resolveOld: (value: boolean) => void = () => undefined
    const oldReply = new Promise<boolean>((resolve) => {
      resolveOld = resolve
    })
    const { respond } = installAgent({
      activate: port.activate,
      respond: (id) => (id === 'plan-a' ? oldReply : Promise.resolve(true)),
    })
    store.set(pendingInteractionsAtom, [a, b])
    render(<InteractionOverlay />)
    await flush()

    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await flush()
    expect(respond).toHaveBeenCalledTimes(1)

    // A 在旧答复回来前被远程处理或取消，B 顶上。
    act(() => {
      removeInteraction('plan-a')
    })
    await flush()
    expect(screen.getByText('B 会话的方案', { selector: '.interaction-reason' })).toBeTruthy()
    await advance(INTERACTION_SWITCH_GUARD_MS)

    // 旧弹窗的迟到回调此时才回来：不得把 B 的输入/按钮状态改掉，也不得移除 B。
    await act(async () => {
      resolveOld(true)
      await Promise.resolve()
    })
    await flush()
    expect(screen.getByText('B 会话的方案', { selector: '.interaction-reason' })).toBeTruthy()
    expect(store.get(pendingInteractionsAtom).map((item) => item.interactionId)).toEqual([
      'plan-b',
    ])
    const approveB = screen.getByRole('button', { name: '批准执行' }) as HTMLButtonElement
    expect(approveB.disabled).toBe(false)
    expect(screen.getByText(/待处理 1\/1/)).toBeTruthy()

    fireEvent.click(approveB)
    await flush()
    expect(respond).toHaveBeenCalledTimes(2)
    expect(respond).toHaveBeenLastCalledWith('plan-b', {
      decision: 'approve',
      feedback: undefined,
    })
  })

  it('渲染进程重新加载后按主进程顺序恢复队列，并沿用已消耗的剩余时间', async () => {
    // 主进程 listPending 恢复：当前激活项排在最前，并带着已消耗后的剩余时间。
    const restoredActive: InteractionRequest = {
      interactionId: 'plan-b',
      kind: 'plan',
      plan: {
        ...planRequest('plan-b', 's-b', 'B 会话恢复后的方案', 60_000).plan,
        remainingMs: 45_000,
      },
    }
    const restoredQueued = planRequest('plan-a', 's-a', 'A 会话排队的方案', 60_000)
    const port = createTimingPort([restoredActive, restoredQueued])
    installAgent({ activate: port.activate })
    render(<InteractionOverlay />)
    await flush()

    act(() => {
      mergeInteractions([restoredActive, restoredQueued])
    })
    await flush()

    expect(screen.getByText('B 会话恢复后的方案', { selector: '.interaction-reason' })).toBeTruthy()
    expect(screen.getByText(/待处理 1\/2/)).toBeTruthy()
    expect(port.activate).toHaveBeenCalledWith('plan-b')
    // 剩余 45 秒：没有被刷新重置成完整的 60 秒。
    expect(screen.getByText(/0:45 后自动不批准/)).toBeTruthy()
    expect(screen.getByRole('tab', { name: /修复并发审批/ }).textContent).toMatch(/1:00/)
  })

  it('plan、approval、askUser 混合排队时切换与提交各自正确', async () => {
    const plan = planRequest('plan-a', 's-a', 'A 会话的方案')
    const approval = approvalRequest('approval-b', 's-b')
    const ask = askRequest('ask-c', 's-c')
    const port = createTimingPort([plan, approval, ask])
    const { respond } = installAgent({ activate: port.activate })
    store.set(pendingInteractionsAtom, [plan, approval, ask])
    render(<InteractionOverlay />)
    await flush()

    // 切换后保留各类型自己的界面与草稿。
    fireEvent.click(screen.getByRole('tab', { name: /更新 README/ }))
    await flush()
    expect(screen.getByText(/需要你的确认/)).toBeTruthy()
    expect(screen.getByText(/将执行的命令/)).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText(/不要杀其他进程/), {
      target: { value: '只删 build 目录' },
    })
    await advance(INTERACTION_SWITCH_GUARD_MS)

    fireEvent.click(screen.getByRole('tab', { name: /通用对话/ }))
    await flush()
    expect(screen.getByText(/Nioma 想确认几件事/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '桌面端' }))
    await advance(INTERACTION_SWITCH_GUARD_MS)
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    await flush()
    expect(screen.getByText(/确认提交回答/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '确认提交' }))
    await flush()
    expect(respond).toHaveBeenLastCalledWith('ask-c', { answers: [['桌面端']] })

    // ask 结算后剩下 plan/approval；切到审批补充反馈并拒绝，草稿不串用。
    expect(screen.getByText('A 会话的方案', { selector: '.interaction-reason' })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /更新 README/ }))
    await flush()
    expect(screen.getByText(/需要你的确认/)).toBeTruthy()
    expect((screen.getByPlaceholderText(/不要杀其他进程/) as HTMLInputElement).value).toBe(
      '只删 build 目录',
    )
    await advance(INTERACTION_SWITCH_GUARD_MS)
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    await flush()
    expect(respond).toHaveBeenLastCalledWith('approval-b', {
      decision: 'deny',
      feedback: '只删 build 目录',
    })

    // 最后只剩方案 A，批准它；各请求都只结算一次。
    expect(screen.getByText('A 会话的方案', { selector: '.interaction-reason' })).toBeTruthy()
    await advance(INTERACTION_SWITCH_GUARD_MS)
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }))
    await flush()
    expect(respond).toHaveBeenLastCalledWith('plan-a', {
      decision: 'approve',
      feedback: undefined,
    })
    expect(respond).toHaveBeenCalledTimes(3)
    expect(store.get(pendingInteractionsAtom)).toEqual([])
  })

  it('所有请求结束后不下发过期计时，卸载时清理定时器', async () => {
    const a = planRequest('plan-a', 's-a', 'A 会话的方案', 60_000)
    const port = createTimingPort([a])
    installAgent({ activate: port.activate })
    store.set(pendingInteractionsAtom, [a])
    const view = render(<InteractionOverlay />)
    await flush()
    expect(screen.getByText(/0:57|1:00/)).toBeTruthy()
    await advance(3_000)
    expect(screen.getByText(/0:57 后自动不批准/)).toBeTruthy()

    act(() => {
      removeInteraction('plan-a')
    })
    await flush()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(store.get(interactionTimingsAtom)).toEqual({})

    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('主进程计时快照更新后以权威时间为准（不靠前端自行递减重置）', async () => {
    const a = planRequest('plan-a', 's-a', 'A 会话的方案', 60_000)
    installAgent({ activate: (async () => ({ activeId: null, timings: [] })) as never })
    store.set(pendingInteractionsAtom, [a])
    render(<InteractionOverlay />)
    await flush()

    // 主进程下发暂停状态：只剩 12 秒，前端只展示不递减。
    act(() => {
      applyInteractionTimings([
        {
          interactionId: 'plan-a',
          active: false,
          remainingMs: 12_400,
          timeoutMs: 60_000,
        },
      ])
    })
    await flush()
    expect(screen.getByText(/已暂停 · 剩余 0:13/)).toBeTruthy()
    await advance(5_000)
    expect(screen.getByText(/已暂停 · 剩余 0:13/)).toBeTruthy()

    // 主进程恢复计时：以它给的截止时间为准。
    act(() => {
      applyInteractionTimings([
        {
          interactionId: 'plan-a',
          active: true,
          expiresAt: Date.now() + 12_400,
          remainingMs: 12_400,
          timeoutMs: 60_000,
        },
      ])
    })
    await flush()
    expect(screen.getByText(/0:13 后自动不批准/)).toBeTruthy()
    await advance(1_000)
    expect(screen.getByText(/0:12 后自动不批准/)).toBeTruthy()
  })
})
