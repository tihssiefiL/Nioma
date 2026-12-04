import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { Markdown } from './Markdown'

function render(text: string): string {
  return renderToStaticMarkup(<Markdown text={text} />)
}

describe('Markdown', () => {
  it('renders headings, lists and quotes as real blocks', () => {
    const html = render('# 标题\n\n- 第一项\n- 第二项\n\n> 引用')
    expect(html).toContain('<h1>标题</h1>')
    expect(html).toContain('<ul>')
    expect(html).toContain('<li>第一项</li>')
    expect(html).toContain('<blockquote>')
  })

  it('renders GFM tables inside a scrollable wrapper', () => {
    const html = render('| 名称 | 值 |\n| --- | --- |\n| 甲 | 1 |')
    expect(html).toContain('<div class="md-table-wrap">')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>名称</th>')
    expect(html).toContain('<td>甲</td>')
  })

  it('renders fenced code blocks and inline code', () => {
    const block = render('```ts\nconst x: number = 1\n```')
    expect(block).toContain('<pre>')
    expect(block).toContain('<code class="language-ts">')
    expect(block).toContain('const x: number = 1')

    const inline = render('运行 `bun test` 即可')
    expect(inline).toContain('<code>bun test</code>')
  })

  it('keeps single line breaks as <br>', () => {
    expect(render('第一行\n第二行')).toMatch(/<br\s*\/?>/)
  })

  it('drops raw HTML from model output', () => {
    const html = render('<script>alert(1)</script>\n\n**安全**')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('alert(1)')
    expect(html).toContain('<strong>安全</strong>')
  })

  it('only allows web and mail links', () => {
    const safe = render('[文档](https://example.com/a)')
    expect(safe).toContain('href="https://example.com/a"')
    expect(safe).toContain('target="_blank"')
    expect(safe).toContain('rel="noreferrer noopener"')

    const mail = render('[邮件](mailto:hi@example.com)')
    expect(mail).toContain('href="mailto:hi@example.com"')

    const unsafe = render('[点我](javascript:alert(1))')
    expect(unsafe).not.toContain('javascript:')
    expect(unsafe).not.toContain('<a')
    expect(unsafe).toContain('点我')

    const relative = render('[本地](file:///etc/passwd)')
    expect(relative).not.toContain('file:')
    expect(relative).not.toContain('<a')
  })

  it('does not auto-load remote images', () => {
    const html = render('![架构图](https://example.com/a.png)')
    expect(html).not.toContain('<img')
    expect(html).toContain('href="https://example.com/a.png"')
    expect(html).toContain('架构图')
  })
})
