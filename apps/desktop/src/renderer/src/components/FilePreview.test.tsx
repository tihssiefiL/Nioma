// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { CodeBlock, MarkdownPreview } from './FilePreview'

afterEach(cleanup)

describe('MarkdownPreview', () => {
  it('renders markdown by default and toggles to source', () => {
    render(<MarkdownPreview content={'# Title\n\nbody text'} name="doc.md" />)
    expect(screen.getByRole('heading', { name: 'Title' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    expect(screen.queryByRole('heading')).toBeNull()
    const pre = document.querySelector('pre.file-preview-body') as HTMLElement
    expect(pre.textContent).toContain('# Title')

    fireEvent.click(screen.getByRole('button', { name: '渲染' }))
    expect(screen.getByRole('heading', { name: 'Title' })).toBeTruthy()
  })

  it('source view shows sourceContent override (frontmatter audit)', () => {
    render(
      <MarkdownPreview
        content={'# Body'}
        sourceContent={'---\nname: demo\n---\n# Body'}
        name="SKILL.md"
      />,
    )
    expect(screen.getByRole('heading', { name: 'Body' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    const pre = document.querySelector('pre.file-preview-body') as HTMLElement
    expect(pre.textContent).toContain('name: demo')
  })
})

describe('CodeBlock', () => {
  it('renders plain text content', () => {
    render(<CodeBlock content={'a,b\n1,2'} name="data.csv" />)
    const pre = document.querySelector('pre.file-preview-body') as HTMLElement
    expect(pre.textContent).toContain('a,b')
    expect(pre.textContent).toContain('1,2')
  })
})

describe('MarkdownPreview TOC', () => {
  it('always shows the left TOC in rendered view and follows its links', () => {
    const content = ['# 总览', '## 一节', '正文', '## 二节', '正文', '### 深层', '正文'].join('\n\n')
    render(<MarkdownPreview content={content} name="doc.md" />)

    // 目录常驻：没有开关按钮。
    expect(screen.queryByRole('button', { name: '目录' })).toBeNull()
    const toc = screen.getByLabelText('文档目录')
    expect(toc.textContent).toContain('总览')
    expect(toc.textContent).toContain('深层')

    // 点击目录项滚动定位：jsdom 没有 scrollIntoView，stub 后断言被调用。
    const scrolled: number[] = []
    Element.prototype.scrollIntoView = () => {
      scrolled.push(1)
    }
    fireEvent.click(screen.getByRole('button', { name: '二节' }))
    expect(scrolled).toHaveLength(1)
  })

  it('shows the TOC even for a document with a single heading', () => {
    render(<MarkdownPreview content={'# 只有一个标题\n\n正文'} name="a.md" />)
    expect(screen.getByLabelText('文档目录').textContent).toContain('只有一个标题')
  })

  it('hides the TOC when there is no heading at all', () => {
    render(<MarkdownPreview content={'只有正文，没有标题'} name="a.md" />)
    expect(screen.queryByLabelText('文档目录')).toBeNull()
  })

  it('ignores heading-like lines inside code fences', () => {
    const content = '# 标题\n\n```ts\nconst a = 1\n```\n\n```md\n# not a heading\n```'
    render(<MarkdownPreview content={content} name="a.md" />)

    const toc = screen.getByLabelText('文档目录')
    expect(toc.textContent).toContain('标题')
    expect(toc.textContent).not.toContain('not a heading')
  })
})
