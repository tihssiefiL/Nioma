// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  CODE_PREVIEW_LINES,
  LARGE_MARKDOWN_CHARS,
  LIST_PREVIEW_ITEMS,
  Markdown,
  TABLE_PAGE_ROWS,
} from './Markdown'

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

function bigMarkdown(sections: number): string {
  const parts: string[] = []
  for (let i = 0; i < sections; i += 1) {
    parts.push(
      `## 第 ${i} 节\n\n`,
      `这是第 ${i} 节的说明段落，包含 **加粗** 与 \`inline-${i}\`，重复填充让整体超过阈值。${'内容'.repeat(120)}\n\n`,
      `- 条目 ${i}-a\n- 条目 ${i}-b\n\n`,
      `| 列 | 值 |\n| --- | --- |\n| a${i} | ${i} |\n\n`,
    )
  }
  parts.push('TAIL-MARKER-END\n')
  return parts.join('')
}

describe('Markdown 大型内容弹性渲染（第十五轮）', () => {
  it('普通消息不进入分页模式，内容完整渲染', () => {
    const { container } = render(<Markdown text={'## 普通\n\n' + '短内容'.repeat(200)} />)
    expect(container.querySelector('.md-elastic-more')).toBeNull()
    expect(container.textContent).toContain('短内容')
  })

  it('大型 Markdown 先显示部分内容与明确提示，展开后完整保留原文（不静默截断）', () => {
    const text = bigMarkdown(80)
    expect(text.length).toBeGreaterThan(LARGE_MARKDOWN_CHARS)
    const { container } = render(<Markdown text={text} />)
    const more = container.querySelector('.md-elastic-more')
    expect(more).not.toBeNull()
    expect(more?.textContent).toContain('内容较长')
    expect(more?.textContent).toContain(text.length.toLocaleString())
    // 初始不包含尾部标记，避免一次性创建整篇 DOM。
    expect(container.textContent).not.toContain('TAIL-MARKER-END')

    fireEvent.click(screen.getByRole('button', { name: '展开下一段' }))
    expect(container.textContent).not.toContain('TAIL-MARKER-END')

    fireEvent.click(screen.getByRole('button', { name: '显示全部内容' }))
    expect(container.textContent).toContain('TAIL-MARKER-END')
    expect(container.textContent).toContain('第 79 节')
    expect(container.querySelector('.md-elastic-more')?.textContent).toContain('已显示完整内容')
    // 安全过滤仍然生效。
    expect(container.querySelector('script')).toBeNull()
  })

  it('大型代码块按行分页，显示完整提示、可展开并可复制完整代码', () => {
    const write = vi.fn(async (_text: string) => true)
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: { clipboard: { write } },
    })
    const lines = Array.from({ length: 1200 }, (_, i) => `const line_${i} = ${i}`)
    const code = lines.join('\n')
    const text = '```ts\n' + code + '\n```'
    const { container } = render(<Markdown text={text} />)
    const codeEl = container.querySelector('pre code')
    expect(codeEl?.textContent?.split('\n').length).toBe(CODE_PREVIEW_LINES)
    expect(codeEl?.textContent).not.toContain('line_1199')
    expect(container.textContent).toContain(`已显示前 ${CODE_PREVIEW_LINES} / 1,201 行`)

    fireEvent.click(screen.getByRole('button', { name: '复制完整代码' }))
    // react-markdown 代码块源码末尾带一个换行；复制内容与完整源码一致。
    expect(write.mock.calls[0]?.[0]).toBe(code + '\n')

    fireEvent.click(screen.getByRole('button', { name: '显示全部代码' }))
    expect(container.querySelector('pre code')?.textContent).toBe(code + '\n')
    fireEvent.click(screen.getByRole('button', { name: '收起代码' }))
    expect(container.querySelector('pre code')?.textContent?.split('\n').length).toBe(CODE_PREVIEW_LINES)
  })

  it('大型表格按行分页，可分段加载与显示全部', () => {
    const rows = Array.from({ length: 500 }, (_, i) => `| module-${i} | ${i} |`)
    const text = ['| 模块 | 值 |', '| --- | --- |', ...rows].join('\n')
    const { container } = render(<Markdown text={text} />)
    const countRows = (): number => container.querySelectorAll('table tbody tr').length
    expect(countRows()).toBe(TABLE_PAGE_ROWS)
    expect(container.textContent).toContain(`已显示 ${TABLE_PAGE_ROWS} / 500 行表格内容`)
    fireEvent.click(screen.getByRole('button', { name: '再显示 200 行' }))
    expect(countRows()).toBe(TABLE_PAGE_ROWS + 200)
    fireEvent.click(screen.getByRole('button', { name: /显示全部 500 行/ }))
    expect(countRows()).toBe(500)
    fireEvent.click(screen.getByRole('button', { name: '收起表格' }))
    expect(countRows()).toBe(TABLE_PAGE_ROWS)
  })

  it('超长列表按项分页并保留全部条目', () => {
    const items = Array.from({ length: 300 }, (_, i) => `- 列表项 ${i}`)
    const { container } = render(<Markdown text={items.join('\n')} />)
    expect(container.querySelectorAll('li').length).toBe(LIST_PREVIEW_ITEMS + 1)
    expect(screen.getByText(/已显示 80 \/ 300 项/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '显示全部' }))
    expect(container.querySelectorAll('li').length).toBeGreaterThanOrEqual(300)
    expect(container.textContent).toContain('列表项 299')
  })

  it('大型内容中的危险链接与原始 HTML 仍被过滤', () => {
    const text = '<script>alert(1)</script>\n\n' + bigMarkdown(60) + '\n[危险](javascript:alert(2))\n'
    const { container } = render(<Markdown text={text} />)
    fireEvent.click(screen.getByRole('button', { name: '显示全部内容' }))
    expect(container.textContent).toContain('危险')
    expect(container.innerHTML).not.toContain('javascript:')
    expect(container.querySelector('a[href^="javascript"]')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
  })
})
