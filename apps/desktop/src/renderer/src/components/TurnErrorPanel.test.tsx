// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunErrorInfo } from '@nioma/protocol'
import type { ChatMessage } from '../atoms/chat-atoms'
import { TurnErrorPanel } from './TurnErrorPanel'
import { recoveryStateFromMessages } from '../lib/recovery-state'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const repetition: RunErrorInfo = {
  category: 'provider-repetition',
  code: 'PROVIDER_REPETITION',
  title: '模型生成中断',
  message: '模型检测到重复生成，本次运行已中断。此前已完成的修改已保留。',
  raw: 'Provider finish_reason: repetition\nAuthorization: Bearer super-secret-token',
  rawCode: 'repetition',
  resumable: true,
  incompleteToolCalls: [{ name: 'write', reason: 'truncated-arguments' }],
  unknownSideEffects: ['bash'],
}

function assistant(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'a-1',
    role: 'assistant',
    text: '已经生成的部分回答',
    status: 'failed',
    turnId: 't-1',
    error: repetition,
    changes: [{ path: 'src/a.ts', added: 2, removed: 1 }],
    steps: [
      { id: 's1', name: 'read', input: { path: 'a.ts' }, status: 'ok' },
      { id: 's2', name: 'bash', input: { command: 'bun test' }, status: 'error' },
    ],
    outcome: {
      toolFailureCount: 1,
      unresolvedFailures: 1,
      unresolvedTools: ['bash'],
      unresolvedDetails: ['bash: 超时'],
      verification: 'not-run',
      verificationConfigured: true,
    },
    ...overrides,
  }
}

describe('TurnErrorPanel（结构化运行错误展示）', () => {
  it('展示标题、用户可理解原因与已完成工作概况，并提供继续任务与详情', () => {
    const onContinue = vi.fn()
    render(<TurnErrorPanel message={assistant()} sessionId="s-1" onContinue={onContinue} />)
    const panel = screen.getByRole('alert')
    expect(panel.getAttribute('data-error-category')).toBe('provider-repetition')
    expect(panel.textContent).toContain('模型生成中断')
    expect(panel.textContent).toContain('模型检测到重复生成')
    expect(panel.textContent).toContain('已修改 1 个文件（改动已保留）')
    expect(panel.textContent).toContain('1 个工具调用未执行（write')
    expect(panel.textContent).toContain('结果未知（bash）')
    expect(panel.textContent).toContain('自动验收尚未执行')

    fireEvent.click(screen.getByRole('button', { name: '继续任务' }))
    expect(onContinue).toHaveBeenCalledWith('t-1')

    // 原始错误默认折叠在详情中，展开后脱敏显示
    expect(panel.textContent).not.toContain('super-secret-token')
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
    expect(panel.textContent).toContain('provider-repetition')
    expect(panel.textContent).toContain('PROVIDER_REPETITION')
    expect(panel.textContent).toContain('Provider finish_reason: repetition')
    expect(panel.textContent).not.toContain('super-secret-token')
  })

  it('不可恢复错误不显示继续任务，只保留详情与诊断复制', () => {
    const onContinue = vi.fn()
    render(
      <TurnErrorPanel
        message={assistant({
          error: {
            category: 'provider-interrupted',
            code: 'PROVIDER_INTERRUPTED',
            title: '模型身份验证失败',
            message: '模型服务拒绝了身份验证',
            raw: '401 unauthorized',
            resumable: false,
          },
        })}
        onContinue={onContinue}
      />,
    )
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull()
    expect(screen.getByRole('button', { name: '查看详情' })).toBeTruthy()
  })

  it('复制脱敏诊断信息：不包含原始凭据', async () => {
    const write = vi.fn(async (_text: string) => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } })
    // The component uses window.nioma.clipboard.write
    ;(window as unknown as { nioma: unknown }).nioma = { clipboard: { write } }
    render(<TurnErrorPanel message={assistant()} sessionId="s-1" />)
    fireEvent.click(screen.getByRole('button', { name: '复制脱敏诊断信息' }))
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    const text = write.mock.calls[0]![0] as unknown as string
    expect(text).toContain('provider-repetition (PROVIDER_REPETITION)')
    expect(text).toContain('原始码: repetition')
    expect(text).toContain('已修改 1 个文件')
    expect(text).not.toContain('super-secret-token')
    await waitFor(() => expect(screen.getByText('已复制诊断')).toBeTruthy())
  })

  it('旧版 RUN_FAILED 文本推导的错误也能结构化展示', () => {
    render(
      <TurnErrorPanel
        message={assistant({
          error: undefined,
          text: 'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
        })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain('模型生成中断')
  })

  it('正常轮次不渲染错误区', () => {
    const { container } = render(
      <TurnErrorPanel message={assistant({ status: 'done', error: undefined, text: '全部完成' })} />,
    )
    expect(container.firstChild).toBeNull()
  })
})

describe('TurnErrorPanel 与主进程恢复资格一致（第二十一轮收尾）', () => {
  it('最新可恢复中断轮次显示继续任务', () => {
    const onContinue = vi.fn()
    render(
      <TurnErrorPanel
        message={assistant()}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 't-1',
          eligibleTurnId: 't-1',
          unavailableReasons: {},
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '继续任务' }))
    expect(onContinue).toHaveBeenCalledWith('t-1')
  })

  it('中断后出现正常对话：历史中断不显示继续按钮，保留详情与诊断复制入口', () => {
    const onContinue = vi.fn()
    render(
      <TurnErrorPanel
        message={assistant()}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 't-2',
          eligibleTurnId: null,
          unavailableReasons: { 't-1': '只能继续最近一个中断的轮次；后续轮次已经改变了当前状态' },
        }}
      />,
    )
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull()
    expect(screen.getByRole('note').textContent).toContain('只能继续最近一个中断的轮次')
    expect(screen.getByRole('button', { name: '查看详情' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '复制脱敏诊断信息' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
    expect(screen.getByRole('alert').textContent).toContain('PROVIDER_REPETITION')
  })

  it('会话运行中/结算待补偿：继续按钮禁用并显示阻塞原因，点击不会发送', () => {
    const onContinue = vi.fn()
    render(
      <TurnErrorPanel
        message={assistant()}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 't-1',
          eligibleTurnId: 't-1',
          unavailableReasons: {},
          blockedReason: '上一轮对话历史尚未完成结算，正在等待补偿',
        }}
      />,
    )
    const button = screen.getByRole('button', { name: '继续任务' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(screen.getByRole('note').textContent).toContain('尚未完成结算')
    fireEvent.click(button)
    expect(onContinue).not.toHaveBeenCalled()
  })

  it('双击继续任务只触发一次发送', async () => {
    let resolveContinue: () => void = () => undefined
    const onContinue = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveContinue = resolve
        }),
    )
    render(
      <TurnErrorPanel
        message={assistant()}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 't-1',
          eligibleTurnId: 't-1',
          unavailableReasons: {},
        }}
      />,
    )
    const button = screen.getByRole('button', { name: '继续任务' })
    fireEvent.click(button)
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onContinue).toHaveBeenCalledTimes(1)
    resolveContinue()
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1))
  })

  it('资格尚未加载时不显示继续按钮；继续成功后再次查看旧错误不再可操作', () => {
    const onContinue = vi.fn()
    const view = render(
      <TurnErrorPanel message={assistant()} sessionId="s-1" onContinue={onContinue} recovery={null} />,
    )
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull()
    view.rerender(
      <TurnErrorPanel
        message={assistant()}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 't-1',
          eligibleTurnId: 't-1',
          unavailableReasons: {},
        }}
      />,
    )
    expect(screen.getByRole('button', { name: '继续任务' })).toBeTruthy()
    view.rerender(
      <TurnErrorPanel
        message={assistant()}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 't-2',
          eligibleTurnId: null,
          unavailableReasons: { 't-1': '已发起继续任务；该中断轮次不再是当前分支最后一个轮次' },
        }}
      />,
    )
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull()
    expect(screen.getByRole('note').textContent).toContain('已发起继续任务')
  })

  it('切换会话后再切回：各自按所属会话的主进程资格展示', () => {
    const onContinue = vi.fn()
    const view = render(
      <TurnErrorPanel
        message={assistant({ turnId: 's1-t1' })}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 's1-t1',
          eligibleTurnId: 's1-t1',
          unavailableReasons: {},
        }}
      />,
    )
    expect(screen.getByRole('button', { name: '继续任务' })).toBeTruthy()

    view.rerender(
      <TurnErrorPanel
        message={assistant({ turnId: 's2-t1' })}
        sessionId="s-2"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-2',
          lastTurnId: 's2-t2',
          eligibleTurnId: null,
          unavailableReasons: { 's2-t1': '只能继续最近一个中断的轮次；后续轮次已经改变了当前状态' },
        }}
      />,
    )
    expect(screen.queryByRole('button', { name: '继续任务' })).toBeNull()
    expect(screen.getByRole('note').textContent).toContain('只能继续最近一个中断的轮次')

    view.rerender(
      <TurnErrorPanel
        message={assistant({ turnId: 's1-t1' })}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 's1-t1',
          eligibleTurnId: 's1-t1',
          unavailableReasons: {},
        }}
      />,
    )
    expect(screen.getByRole('button', { name: '继续任务' })).toBeTruthy()
  })

  it('旧版 RUN_FAILED repetition 文本在最新轮次仍可继续', () => {
    const onContinue = vi.fn()
    render(
      <TurnErrorPanel
        message={assistant({
          error: undefined,
          text: 'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
        })}
        sessionId="s-1"
        onContinue={onContinue}
        recovery={{
          sessionId: 's-1',
          lastTurnId: 't-1',
          eligibleTurnId: 't-1',
          unavailableReasons: {},
        }}
      />,
    )
    expect(screen.getByRole('button', { name: '继续任务' })).toBeTruthy()
  })
})

describe('Renderer 兜底资格与主进程共享协议语义', () => {
  it('最新中断可继续，后续正常对话后旧中断不可继续；长历史同样按完整轮次判定', () => {
    const first = assistant({ id: 'a-1', turnId: 't-1' })
    const normal = assistant({
      id: 'a-2',
      turnId: 't-2',
      status: 'done',
      error: undefined,
      text: '后续正常对话',
    })
    expect(recoveryStateFromMessages('s-1', [first])).toMatchObject({
      lastTurnId: 't-1',
      eligibleTurnId: 't-1',
    })
    const afterNormal = recoveryStateFromMessages('s-1', [first, normal])
    expect(afterNormal.eligibleTurnId).toBeNull()
    expect(afterNormal.unavailableReasons['t-1']).toContain('只能继续最近一个中断的轮次')

    const longHistory = [
      ...Array.from({ length: 80 }, (_, index) =>
        assistant({
          id: `n-${index}`,
          turnId: `n-${index}`,
          status: 'done',
          error: undefined,
          text: '正常回答',
        }),
      ),
      assistant({ id: 'old', turnId: 'old-error' }),
      assistant({ id: 'latest', turnId: 'latest-error' }),
    ]
    const state = recoveryStateFromMessages('s-1', longHistory)
    expect(state.eligibleTurnId).toBe('latest-error')
    expect(state.unavailableReasons['old-error']).toBeTruthy()
  })
})
