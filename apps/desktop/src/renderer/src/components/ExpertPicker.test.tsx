// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ExpertProfile } from '@nioma/protocol'
import { ExpertPicker } from './ExpertPicker'

function expert(id: string, name: string): ExpertProfile {
  return {
    id,
    name,
    description: '',
    category: 'engineering',
    systemPrompt: '',
    capabilities: ['backend'],
    limitations: [],
    allowedTools: ['read'],
    writeScope: 'readonly',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

afterEach(cleanup)

describe('ExpertPicker recommendation reasons', () => {
  const experts = [expert('e1', '服务端专家'), expert('e2', '前端专家')]

  it('shows why an expert is recommended, not just a badge', () => {
    render(
      <ExpertPicker
        experts={experts}
        selected={['e1']}
        onChange={() => {}}
        recommendedIds={['e1']}
        reasons={{ e1: ['需求提到「接口」', '项目语言 java'] }}
      />,
    )

    expect(screen.getByText('推荐')).toBeTruthy()
    // 只标「推荐」而不说依据，用户无法判断该不该信它。
    expect(screen.getByText('需求提到「接口」 · 项目语言 java')).toBeTruthy()
  })

  it('caps the reasons at three so one card cannot flood the picker', () => {
    render(
      <ExpertPicker
        experts={experts}
        selected={[]}
        onChange={() => {}}
        recommendedIds={['e1']}
        reasons={{ e1: ['一', '二', '三', '四', '五'] }}
      />,
    )
    expect(screen.getByText('一 · 二 · 三')).toBeTruthy()
  })

  it('renders no reason line when there is nothing to explain', () => {
    const { container } = render(
      <ExpertPicker experts={experts} selected={[]} onChange={() => {}} />,
    )
    expect(container.querySelector('.expert-card-reasons')).toBeNull()
    expect(screen.queryByText('推荐')).toBeNull()
  })

  it('keeps the selection contract while showing reasons', () => {
    const onChange = vi.fn()
    render(
      <ExpertPicker
        experts={experts}
        selected={['e1']}
        onChange={onChange}
        recommendedIds={['e2']}
        reasons={{ e2: ['项目依赖 vue'] }}
      />,
    )

    fireEvent.click(screen.getByRole('checkbox', { name: /前端专家/ }))
    expect(onChange).toHaveBeenCalledWith(['e1', 'e2'])
  })
})