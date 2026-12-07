import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { FlatEntry } from '../lib/mentions'
import { MentionPicker } from './MentionPicker'

const candidates: FlatEntry[] = [
  { name: 'main.ts', path: 'src/main.ts', type: 'file', source: 'project', token: 'src/main.ts' },
  { name: 'lib', path: 'src/lib', type: 'dir', source: 'project', token: 'src/lib' },
  { name: 'README.md', path: 'README.md', type: 'file', source: 'project', token: 'README.md' },
]

function render(props: Partial<Parameters<typeof MentionPicker>[0]> = {}): string {
  return renderToStaticMarkup(
    <MentionPicker
      query="ma"
      candidates={candidates}
      activeIndex={0}
      onPick={() => {}}
      onHover={() => {}}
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
    expect(html).toContain('class="mention-query">@ma</span>')
  })

  it('tags generated files so they are not read as project paths', () => {
    const html = render({
      candidates: [
        ...candidates,
        {
          name: 'report.md',
          path: 'report.md',
          type: 'file',
          source: 'generated',
          token: 'gen:report.md',
        },
      ],
    })
    expect(html).toContain('class="mention-scope"')
    expect(html).toContain('会话生成')
  })

  it('splits each row into file name and folder chain', () => {
    const html = render()
    expect(html).toContain('class="mention-name">main.ts</span>')
    expect(html).toContain('class="mention-dir">src</span>')
    expect(html).toContain('class="mention-name">README.md</span>')
    // Root-level files have no folder chain to show.
    expect(html).not.toContain('class="mention-dir"></span>')
  })

  it('marks directories and the keyboard highlight', () => {
    const html = render({ activeIndex: 1 })
    expect(html).toContain('mention-option dir active')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('class="mention-kind"')
    expect(html).toContain('data-path="src/lib"')
  })

  it('documents Enter, Tab-continue and Esc in the footer', () => {
    const html = render()
    expect(html).toContain('<kbd>Enter</kbd> 引用')
    expect(html).toContain('<kbd>Tab</kbd> 连续引用')
    expect(html).toContain('<kbd>Esc</kbd> 关闭')
    expect(html).toContain('aria-label="关闭引用列表"')
  })

  it('shows a guidance empty state instead of collapsing', () => {
    const html = render({ candidates: [], query: 'zzz' })
    expect(html).toContain('没有匹配的文件')
    expect(html).toContain('试试文件名、目录名或路径片段')
    expect(html).not.toContain('class="mention-option')
  })
})
