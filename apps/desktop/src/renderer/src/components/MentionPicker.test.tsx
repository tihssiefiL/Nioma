// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { cleanup, fireEvent, render as mount, screen } from '@testing-library/react'
import { afterEach } from 'vitest'
import type { MentionRow } from '../lib/mention-tree'
import { MentionPicker } from './MentionPicker'

afterEach(cleanup)

function row(overrides: Partial<MentionRow> & Pick<MentionRow, 'entry'>): MentionRow {
  return {
    depth: 0,
    hasChildren: false,
    expanded: false,
    match: null,
    context: false,
    ...overrides,
  }
}

const rows: MentionRow[] = [
  row({
    entry: { name: 'gin-demo', path: 'gin-demo', type: 'dir', source: 'project', token: 'gin-demo' },
    depth: 0,
    hasChildren: true,
    expanded: true,
  }),
  row({
    entry: {
      name: 'internal',
      path: 'gin-demo/internal',
      type: 'dir',
      source: 'project',
      token: 'gin-demo/internal',
    },
    depth: 1,
    hasChildren: true,
    context: true,
  }),
  row({
    entry: {
      name: 'config.go',
      path: 'gin-demo/internal/config.go',
      type: 'file',
      source: 'project',
      token: 'gin-demo/internal/config.go',
    },
    depth: 2,
    match: { start: 0, end: 4 },
  }),
]

function render(props: Partial<Parameters<typeof MentionPicker>[0]> = {}): string {
  return renderToStaticMarkup(
    <MentionPicker
      query="conf"
      rows={rows}
      activeIndex={0}
      onPick={() => {}}
      onHover={() => {}}
      onToggle={() => {}}
      onEscape={() => {}}
      {...props}
    />,
  )
}

describe('MentionPicker', () => {
  it('renders a header with count and query instead of a bare path list', () => {
    const html = render()
    expect(html).toContain('class="mention-pop"')
    expect(html).toContain('class="mention-title">引用文件</span>')
    expect(html).toContain('class="mention-count">3</span>')
    expect(html).toContain('class="mention-query">@conf</span>')
    expect(html).toContain('role="tree"')
  })

  it('indents rows by depth so nesting is visible without a repeated path chain', () => {
    const html = render()
    expect(html).toContain('padding-left:8px')
    expect(html).toContain('padding-left:22px')
    expect(html).toContain('padding-left:36px')
    expect(html).toContain('aria-level="1"')
    expect(html).toContain('aria-level="3"')
    // 路径链已经由缩进表达，右侧不再重复一遍目录名。
    expect(html).not.toContain('mention-dir')
  })

  it('shows folders as expandable and rotates the twisty when open', () => {
    const html = render()
    expect(html).toContain('mention-twisty is-open')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('aria-expanded="false"')
    // 文件行没有展开语义，也不该出现箭头。
    expect(html.match(/aria-expanded/g) ?? []).toHaveLength(2)
  })

  it('highlights the matched span and dims the context ancestors', () => {
    const html = render()
    expect(html).toContain('<mark class="mention-hit">conf</mark>')
    expect(html).toContain('mention-option dir is-context')
  })

  it('tags generated files so they are not read as project paths', () => {
    const html = render({
      rows: [
        ...rows,
        row({
          entry: {
            name: 'report.md',
            path: 'report.md',
            type: 'file',
            source: 'generated',
            token: 'gen:report.md',
          },
        }),
      ],
    })
    expect(html).toContain('class="mention-scope" title="本会话生成的文件，不属于项目"')
    expect(html).toContain('class="mention-sep"')
    expect(html).toContain('会话生成')
  })

  it('marks the keyboard highlight', () => {
    const html = render({ activeIndex: 1 })
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('class="mention-option dir is-context active"')
    expect(html).toContain('data-path="gin-demo/internal"')
  })

  it('documents expand, collapse and pick keys in the footer', () => {
    const html = render()
    expect(html).toContain('<kbd>→</kbd> 展开')
    expect(html).toContain('<kbd>←</kbd> 收起 / 上级')
    expect(html).toContain('<kbd>Enter</kbd> 引用')
    expect(html).toContain('<kbd>Esc</kbd> 关闭')
    expect(html).toContain('aria-label="关闭引用列表"')
    // Tab 连续引用的功能没变，提示也不能断。
    expect(html).toContain('<kbd>Tab</kbd> 连续引用')
  })

  it('tells the user when results were cut off', () => {
    expect(render({ truncated: true })).toContain('结果过多，继续输入以缩小范围')
    expect(render()).not.toContain('结果过多，继续输入以缩小范围')
  })

  it('picks a folder on a row click and only expands from the twisty', () => {
    const onPick = vi.fn()
    const onToggle = vi.fn()
    mount(
      <MentionPicker
        query=""
        rows={rows}
        activeIndex={0}
        onPick={onPick}
        onHover={() => {}}
        onToggle={onToggle}
        onEscape={() => {}}
      />,
    )

    // 点目录名 = 选择这个目录（引用整目录），不展开。
    fireEvent.mouseDown(screen.getByRole('treeitem', { name: /gin-demo/ }))
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'gin-demo', type: 'dir' }),
      'close',
    )
    expect(onToggle).not.toHaveBeenCalled()

    // 点箭头 = 只展开，不选择。
    fireEvent.mouseDown(screen.getByLabelText('收起目录'))
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledTimes(1)
  })

  it('shows a guidance empty state instead of collapsing', () => {
    const html = render({ rows: [], query: 'zzz' })
    expect(html).toContain('没有匹配的文件')
    expect(html).toContain('试试文件名、目录名或路径片段')
    expect(html).not.toContain('class="mention-option')
  })
})
