// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { AskUserPayload, ApprovalPayload, PlanPayload } from '@nioma/protocol'
import { pendingInteractionsAtom } from '../atoms/interaction-atoms'
import { InteractionOverlay } from './InteractionOverlay'

/**
 * ask_user 的向导式交互：一次只露一题、单选答完自动前进、提交前必须复核，
 * 并且复核里要把未回答的题明确列出来。
 *
 * 这里不碰倒计时：payload 不带 expiresAt，避免定时器把断言搅乱。
 */

function askPayload(): AskUserPayload {
  return {
    sessionId: 's1',
    runId: 'r1',
    timeoutMs: 600_000,
    questions: [
      {
        id: 'q1',
        header: '部署方式',
        question: '选哪种部署？',
        options: [{ label: '本地' }, { label: '云端' }],
      },
      {
        id: 'q2',
        header: '是否迁移',
        question: '要迁移旧数据吗？',
        options: [{ label: '迁移' }],
      },
    ],
  }
}

function mount(payload: AskUserPayload = askPayload()): { respond: ReturnType<typeof vi.fn> } {
  const respond = vi.fn(async () => true)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    value: { agent: { respond } },
  })
  getDefaultStore().set(pendingInteractionsAtom, [
    { interactionId: 'i1', kind: 'ask_user', askUser: payload },
  ])
  render(<InteractionOverlay />)
  return { respond }
}

afterEach(() => {
  cleanup()
  getDefaultStore().set(pendingInteractionsAtom, [])
  vi.restoreAllMocks()
})

function approvalPayload(): ApprovalPayload {
  return {
    sessionId: 's1',
    runId: 'r1',
    toolName: 'bash',
    command: 'rm -rf build',
    cwd: '/proj/demo',
    signature: 'rm -rf build@/proj/demo',
    rule: { id: 'rm', title: '删除目录', reason: '递归删除' },
    preview: ['删除 build 目录'],
    timeoutMs: 120_000,
  }
}

function planPayload(): PlanPayload {
  return {
    sessionId: 's1',
    runId: 'r1',
    goal: '把旧接口下线',
    steps: ['删路由', '改测试'],
    scope: ['src/routes.ts'],
    verification: ['bun test'],
    timeoutMs: 900_000,
  }
}

type MountedRequest =
  | { interactionId: string; kind: 'approval'; approval: ApprovalPayload }
  | { interactionId: string; kind: 'plan'; plan: PlanPayload }

function mountInteraction(request: MountedRequest): { respond: ReturnType<typeof vi.fn> } {
  const respond = vi.fn(async () => true)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    value: { agent: { respond } },
  })
  getDefaultStore().set(pendingInteractionsAtom, [request])
  render(<InteractionOverlay />)
  return { respond }
}

describe('宿主请求弹层不会被「关别的东西」顺手拒绝', () => {
  it('审批弹层：按 Esc 不拒绝，点遮罩不拒绝，只有按「拒绝」才拒绝', async () => {
    const { respond } = mountInteraction({
      interactionId: 'i1',
      kind: 'approval',
      approval: approvalPayload(),
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.mouseDown(document.querySelector('.interaction-backdrop') as HTMLElement)
    fireEvent.click(document.querySelector('.interaction-backdrop') as HTMLElement)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(respond).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /拒绝/ }))
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1))
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ decision: 'deny' })
  })

  it('方案审批弹层：按 Esc 不会拒绝', async () => {
    const { respond } = mountInteraction({
      interactionId: 'i2',
      kind: 'plan',
      plan: planPayload(),
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(respond).not.toHaveBeenCalled()
  })

  it('方案很长时正文单独滚动，操作按钮留在滚动区外', () => {
    const plan = planPayload()
    plan.steps = Array.from({ length: 20 }, (_, index) => `第 ${index + 1} 步：改一处很长的说明`)
    mountInteraction({ interactionId: 'i3', kind: 'plan', plan })

    expect(screen.getByText(plan.steps[0]!).closest('.plan-scroll')).toBeTruthy()
    expect(screen.getByText('src/routes.ts').closest('.plan-scroll')).toBeTruthy()
    for (const name of ['调整后重来', '本会话不用再问', '批准执行']) {
      expect(screen.getByRole('button', { name }).closest('.plan-scroll')).toBeNull()
    }
  })
})

describe('ask_user wizard', () => {
  it('shows one question at a time with a progress indicator', () => {
    mount()
    expect(screen.getByText('选哪种部署？')).toBeTruthy()
    expect(screen.queryByText('要迁移旧数据吗？')).toBeNull()
    expect(screen.getByText('第 1 / 2 题')).toBeTruthy()
  })

  it('distinguishes single and multiple choices and keeps actions outside scrolling content', () => {
    const payload = askPayload()
    payload.questions[1] = {
      id: 'multi', header: '平台', question: '需要哪些平台？', multiple: true,
      options: [{ label: '手机' }, { label: '桌面' }],
    }
    mount(payload)
    expect(screen.getByText('单选')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '本地' }))
    expect(screen.getByText('多选')).toBeTruthy()
    for (const name of ['手机', '桌面']) fireEvent.click(screen.getByRole('button', { name }))
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(2)
    const submit = screen.getByRole('button', { name: '提交回答' })
    expect(submit.closest('.ask-scroll')).toBeNull()
    fireEvent.click(submit)
    expect(screen.getByText('手机、桌面').closest('.ask-scroll')).toBeTruthy()
    expect(screen.getByRole('button', { name: '确认提交' }).closest('.ask-scroll')).toBeNull()
  })

  it('advances to the next question as soon as a single choice is picked', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: '本地' }))
    expect(screen.getByText('要迁移旧数据吗？')).toBeTruthy()
    expect(screen.queryByText('选哪种部署？')).toBeNull()
    expect(screen.getByText('第 2 / 2 题')).toBeTruthy()
  })

  it('jumps to whichever question the user clicks in the step list', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: '第 2 题：是否迁移（未回答）' }))
    expect(screen.getByText('要迁移旧数据吗？')).toBeTruthy()
  })

  it('warns about unanswered questions before submitting and sends nothing yet', () => {
    const { respond } = mount()
    fireEvent.click(screen.getByRole('button', { name: '本地' }))
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))

    expect(screen.getByText('确认提交回答')).toBeTruthy()
    expect(screen.getByText(/还有 1 个问题没有回答/)).toBeTruthy()
    expect(screen.getByText('未回答')).toBeTruthy()
    expect(respond).not.toHaveBeenCalled()
  })

  it('submits after confirmation, keeping one answer row per question', async () => {
    const { respond } = mount()
    fireEvent.click(screen.getByRole('button', { name: '本地' }))
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    fireEvent.click(screen.getByRole('button', { name: '确认提交' }))

    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1))
    expect(respond).toHaveBeenCalledWith('i1', { answers: [['本地'], []] })
  })

  it('lets the user go back from the review and keep editing', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: '下一题' }))
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    expect(screen.getByText('确认提交回答')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '返回修改' }))
    // 回到进入复核时所在的那一题，而不是跳回第一题。
    expect(screen.getByText('要迁移旧数据吗？')).toBeTruthy()
    expect(screen.queryByText('确认提交回答')).toBeNull()
  })

  it('reports every question as answered in the review when none were skipped', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: '本地' }))
    fireEvent.click(screen.getByRole('button', { name: '迁移' }))
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))

    expect(screen.getByText('全部 2 个问题都已回答。')).toBeTruthy()
    expect(screen.queryByText(/没有回答/)).toBeNull()
  })

  it('confirms before skipping and then sends empty answers, not the selections', async () => {
    const { respond } = mount()
    fireEvent.click(screen.getByRole('button', { name: '本地' }))
    fireEvent.click(screen.getByRole('button', { name: '全部跳过' }))

    expect(screen.getByText('跳过这些提问？')).toBeTruthy()
    expect(respond).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '确认跳过' }))
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1))
    // 跳过就是“一题都不答”，已经点过的选项不能被偷偷提交上去。
    expect(respond).toHaveBeenCalledWith('i1', { answers: [[], []] })
  })
})
