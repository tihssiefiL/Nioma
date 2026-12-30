// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ChangedFile, TurnDeliverable, TurnInteraction } from '@nioma/protocol'
import { TurnDeliverables, TurnInteractions } from './TurnMeta'

function change(path: string, added = 1, removed = 0): ChangedFile {
  return { path, added, removed }
}

function bubble(): HTMLElement | null {
  // 气泡带 aria-hidden（装饰性），查询时要包含隐藏元素。
  return screen.queryByRole('tooltip', { hidden: true })
}

function chipText(): string {
  return document.querySelector('.interaction-chip')?.textContent ?? ''
}

/** 悬停到 chip 上并推过 Tooltip 的延迟，返回显示出来的气泡。 */
function hoverChip(): HTMLElement {
  const chip = document.querySelector('.interaction-chip')
  if (!chip) throw new Error('没有渲染 chip')
  fireEvent.mouseEnter(chip.parentElement as HTMLElement)
  act(() => {
    vi.advanceTimersByTime(200)
  })
  const node = bubble()
  if (!node) throw new Error('气泡没有出现')
  return node
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('TurnDeliverables', () => {
  it('chip 只留计数，不再重复「交付 · 交付 5」', () => {
    render(
      <TurnDeliverables
        deliverables={[{ path: 'src/a.ts', note: '新增入口' }, { path: 'src/b.ts', note: '' }]}
        changes={[change('src/a.ts', 12, 3), change('src/c.ts', 2, 1)]}
      />,
    )
    expect(chipText()).toBe('交付 2 · 一致 1 · 仅声明 1 · 未声明 1')
  })

  it('明细按状态分组，路径拆成目录与文件名，行尾带行数', () => {
    const deliverables: TurnDeliverable[] = [
      { path: 'src/a.ts', note: '新增入口' },
      { path: 'src/b.ts', note: '' },
    ]
    render(<TurnDeliverables deliverables={deliverables} changes={[change('src/a.ts', 12, 3)]} />)

    const detail = hoverChip()
    expect(detail.textContent).toContain('一致')
    expect(detail.textContent).toContain('声明了但没改动')
    expect(detail.textContent).toContain('新增入口')
    expect(detail.textContent).toContain('+12')
    expect(detail.textContent).toContain('−3')

    const first = detail.querySelector('.tooltip-detail-row') as HTMLElement
    expect(first.querySelector('.tooltip-detail-dir')?.textContent).toBe('src/')
    expect(first.querySelector('.tooltip-detail-name')?.textContent).toBe('a.ts')
    // 断行点留在分隔符之后，而不是把目录名拦腰切开。
    expect(first.querySelector('.tooltip-detail-dir wbr')).not.toBeNull()
  })

  it('家目录前缀显示成 ~，避免每行被同一段绝对路径占满', () => {
    render(
      <TurnDeliverables
        deliverables={[{ path: 'C:/Users/yangz/.nioma-dev/skills-index.json', note: '' }]}
        changes={[]}
      />,
    )

    const first = hoverChip().querySelector('.tooltip-detail-row') as HTMLElement
    expect(first.querySelector('.tooltip-detail-dir')?.textContent).toBe('~/.nioma-dev/')
    expect(first.querySelector('.tooltip-detail-name')?.textContent).toBe('skills-index.json')
  })

  it('明细超过上限时截断并交代剩余数量', () => {
    const deliverables: TurnDeliverable[] = Array.from({ length: 10 }, (_, index) => ({
      path: `src/file-${index}.ts`,
      note: '',
    }))
    render(<TurnDeliverables deliverables={deliverables} changes={[]} />)

    const detail = hoverChip()
    expect(detail.querySelectorAll('.tooltip-detail-row').length).toBe(6)
    expect(detail.textContent).toContain('另有 4 项未列出')
  })

  it('模型声明与宿主识别分组展示，来源清晰区分', () => {
    render(
      <TurnDeliverables
        deliverables={[
          { path: 'src/a.ts', note: '模型说明', source: 'model' },
          { path: 'src/b.ts', note: '修改文件（+2/-0 行）', source: 'host' },
        ]}
        changes={[change('src/a.ts', 2, 0), change('src/b.ts', 2, 0)]}
      />,
    )
    expect(chipText()).toBe('交付 2 · 一致 1 · 宿主识别 1')
    const detail = hoverChip()
    expect(detail.textContent).toContain('宿主识别（模型未声明）')
    expect(detail.textContent).toContain('模型说明')
    expect(detail.textContent).toContain('修改文件（+2/-0 行）')
  })

  it('没有声明时不渲染 chip', () => {
    const { container } = render(<TurnDeliverables deliverables={[]} changes={[change('src/a.ts')]} />)
    expect(container.querySelector('.interaction-chip')).toBeNull()
  })
})

describe('TurnInteractions', () => {
  const interactions: TurnInteraction[] = [
    {
      id: 'i1',
      kind: 'approval',
      verdict: 'denied',
      source: 'user',
      tool: 'Bash',
      ruleTitle: '危险命令',
      at: 1,
    },
    { id: 'i2', kind: 'approval', verdict: 'approved', source: 'timeout', tool: 'Bash', at: 2 },
    {
      id: 'i3',
      kind: 'ask_user',
      verdict: 'answered',
      source: 'user',
      answers: [{ header: '改动范围', question: '改哪些文件？', picks: ['仅渲染层'] }],
      at: 3,
    },
  ]

  it('明细逐条回放判定、来源与问答内容', () => {
    render(<TurnInteractions interactions={interactions} />)

    const detail = hoverChip()
    expect(detail.textContent).toContain('拒绝')
    expect(detail.textContent).toContain('危险命令')
    expect(detail.textContent).toContain('超时')
    expect(detail.textContent).toContain('已回答')
    expect(detail.textContent).toContain('改动范围')
    expect(detail.textContent).toContain('仅渲染层')
  })

  it('没有交互时不渲染 chip', () => {
    const { container } = render(<TurnInteractions interactions={[]} />)
    expect(container.querySelector('.interaction-chip')).toBeNull()
  })
})
