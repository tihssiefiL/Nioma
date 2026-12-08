// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SkillInfo } from '@nioma/protocol'
import { SkillPinSelector } from './SkillPinSelector'

function skill(name: string, global = true): SkillInfo {
  return {
    name,
    description: `${name} 的描述`,
    location: `/skills/${name}/SKILL.md`,
    source: 'user',
    global,
    usage: null,
    stale: false,
  }
}

afterEach(cleanup)

describe('SkillPinSelector', () => {
  it('opens the popover and reports toggles through onSelect', () => {
    const onSelect = vi.fn()
    render(<SkillPinSelector skills={[skill('alpha'), skill('beta')]} pins={[]} onSelect={onSelect} />)

    fireEvent.click(screen.getByRole('button', { name: /技能/ }))
    expect(screen.getByRole('dialog', { name: '指定技能' })).toBeTruthy()

    fireEvent.click(screen.getByLabelText('alpha'))
    expect(onSelect).toHaveBeenCalledWith(['alpha'])
  })

  it('shows the pin count on the trigger and checks pinned skills', () => {
    render(<SkillPinSelector skills={[skill('alpha'), skill('beta')]} pins={['alpha']} onSelect={vi.fn()} />)

    expect(screen.getByRole('button', { name: /技能 · 1/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /技能/ }))
    expect((screen.getByLabelText('alpha') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('beta') as HTMLInputElement).checked).toBe(false)
  })

  it('unchecking a pinned skill removes it from the list', () => {
    const onSelect = vi.fn()
    render(<SkillPinSelector skills={[skill('alpha'), skill('beta')]} pins={['alpha', 'beta']} onSelect={onSelect} />)

    fireEvent.click(screen.getByRole('button', { name: /技能/ }))
    fireEvent.click(screen.getByLabelText('alpha'))
    expect(onSelect).toHaveBeenCalledWith(['beta'])
  })

  it('marks non-global skills and warns about missing pins', () => {
    render(
      <SkillPinSelector
        skills={[skill('alpha', false)]}
        pins={['alpha', 'gone']}
        onSelect={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /技能/ }))
    expect(screen.getByText('未全局启用')).toBeTruthy()
    expect(screen.getByText(/1 个已指定技能不在库中/)).toBeTruthy()
  })

  it('弹层打开后，点击带来的焦点不会让 Tooltip 复活遮挡弹层', () => {
    vi.useFakeTimers()
    try {
      render(<SkillPinSelector skills={[]} pins={[]} onSelect={vi.fn()} />)
      const trigger = screen.getByRole('button', { name: /技能/ })
      // 真实点击顺序：悬停出气泡 → pointerdown 隐藏 → 焦点不得重新拉起。
      fireEvent.mouseEnter(trigger.parentElement as HTMLElement)
      fireEvent.pointerDown(trigger)
      fireEvent.focus(trigger)
      fireEvent.click(trigger)
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(screen.getByRole('dialog', { name: '指定技能' })).toBeTruthy()
      expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows an empty-library note and disables the trigger while busy', () => {
    const { rerender } = render(<SkillPinSelector skills={[]} pins={[]} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /技能/ }))
    expect(screen.getByText(/技能库还是空的/)).toBeTruthy()

    rerender(<SkillPinSelector skills={[]} pins={[]} busy onSelect={vi.fn()} />)
    expect((screen.getByRole('button', { name: /技能/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})