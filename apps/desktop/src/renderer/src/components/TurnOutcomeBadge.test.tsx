// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TurnOutcomeBadge, describeTurnOutcome } from './TurnOutcomeBadge'

const base = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run' as const,
}

describe('TurnOutcomeBadge', () => {
  it('干净完成且未运行验收时不显示噪音标签', () => {
    expect(describeTurnOutcome(base)).toBeNull()
    const { container } = render(<TurnOutcomeBadge outcome={base} />)
    expect(container.textContent).toBe('')
  })

  it('自动验收未通过时明确展示', () => {
    const display = describeTurnOutcome({ ...base, verification: 'failed' })
    expect(display?.label).toBe('自动验收未通过')
    expect(display?.tone).toBe('danger')
  })

  it('未执行验收不显示「已验证」', () => {
    const display = describeTurnOutcome({ ...base, verification: 'not-run' })
    expect(display).toBeNull()
    expect(JSON.stringify(display)).not.toContain('已验证')
  })

  it('存在未解决失败时展示数量与细节', () => {
    const outcome = {
      ...base,
      toolFailureCount: 1,
      unresolvedFailures: 1,
      unresolvedTools: ['bash'],
      unresolvedDetails: ['bash(bun test): FAIL'],
    }
    expect(describeTurnOutcome(outcome)).toMatchObject({
      tone: 'warning',
      label: '存在 1 项未解决失败',
    })
    render(<TurnOutcomeBadge outcome={outcome} />)
    expect(screen.getByRole('status').textContent).toContain('存在 1 项未解决失败')
  })

  it('取消的验收显示已取消而不是通过', () => {
    const display = describeTurnOutcome({ ...base, verification: 'cancelled' })
    expect(display?.label).toBe('自动验收已取消')
    expect(display?.tone).toBe('warning')
  })
})

describe('TurnOutcomeBadge 任务交付结果（第十五轮）', () => {
  const outcome = {
    toolFailureCount: 0,
    unresolvedFailures: 0,
    unresolvedTools: [] as string[],
    unresolvedDetails: [] as string[],
    verification: 'not-run' as const,
  }

  it('存在部分交付且有未解决失败时显示部分完成', () => {
    const display = describeTurnOutcome(
      {
        ...outcome,
        toolFailureCount: 1,
        unresolvedFailures: 1,
        unresolvedTools: ['write'],
        unresolvedDetails: ['write(b.txt): EISDIR'],
      },
      { status: 'done', text: '已完成', changes: [{ path: 'a.txt' }] },
    )
    expect(display).toMatchObject({ tone: 'warning', label: '部分完成' })
  })

  it('配置验收但未执行时显示验收未执行', () => {
    const display = describeTurnOutcome(
      { ...outcome, verificationConfigured: true } as never,
      { status: 'done', text: '完成' },
    )
    expect(display?.label).toBe('验收未执行')
  })

  it('无有效输出时显示结果待确认', () => {
    const display = describeTurnOutcome(outcome, { status: 'done', text: '' })
    expect(display?.label).toBe('结果待确认')
  })

  it('用户取消显示已取消，异常中断显示异常中断', () => {
    expect(describeTurnOutcome(outcome, { status: 'stopped' })?.label).toBe('已取消')
    expect(describeTurnOutcome(outcome, { status: 'failed' })?.label).toBe('异常中断')
  })
})
