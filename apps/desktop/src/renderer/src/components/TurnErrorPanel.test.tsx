// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RunErrorInfo } from '@nioma/protocol'
import type { ChatMessage } from '../atoms/chat-atoms'
import { TurnErrorPanel } from './TurnErrorPanel'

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
