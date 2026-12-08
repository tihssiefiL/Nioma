// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render as renderDom, screen, waitFor } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { attachmentPreviewTab, generatedPreviewTab, projectPreviewTab } from '../atoms/preview-atoms'
import { PreviewPane, PreviewTabStrip } from './PreviewTabs'

function render(activeId: string | null): string {
  const tabs = [
    projectPreviewTab('p1', 'docs/guide.md'),
    attachmentPreviewTab('s1', 'a1', 'shot.png'),
    generatedPreviewTab('s1', 'reports/out.txt'),
  ]
  return renderToStaticMarkup(
    <PreviewTabStrip tabs={tabs} activeId={activeId} onActivate={() => {}} onClose={() => {}} />,
  )
}

describe('PreviewTabStrip', () => {
  it('renders one closable tab per preview target, titled by file name', () => {
    const html = render(null)
    // 三个预览标签 + 每个标签一个关闭按钮；固定 Tab 由 SidePanel 渲染，不在这里。
    expect(html.match(/class="side-preview-tab[ "`]/g) ?? []).toHaveLength(3)
    expect(html.match(/class="side-preview-close"/g) ?? []).toHaveLength(3)
    expect(html).toContain('>guide.md<')
    expect(html).toContain('>shot.png<')
    expect(html).toContain('>out.txt<')
    expect(html).toContain('aria-label="关闭预览：guide.md"')
    expect(html).toContain('title="docs/guide.md"')
  })

  it('marks exactly the active tab as selected', () => {
    const html = render(projectPreviewTab('p1', 'docs/guide.md').id)
    expect(html.match(/aria-selected="true"/g) ?? []).toHaveLength(1)
    expect(html.match(/aria-selected="false"/g) ?? []).toHaveLength(2)
    expect(html).toContain('class="side-preview-tab active"')
  })

  it('renders no tabs when nothing is open', () => {
    const html = renderToStaticMarkup(
      <PreviewTabStrip tabs={[]} activeId={null} onActivate={() => {}} onClose={() => {}} />,
    )
    expect(html).toBe('')
  })
})

describe('PreviewPane markdown rendering', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        agent: { poll: vi.fn(async () => []) },
        attachments: {
          readGenerated: vi.fn(async (_sessionId: string, path: string) => ({
            path,
            content: '# 交接标题\n\n正文 **加粗** 与 `代码`。',
            truncated: false,
            binary: false,
          })),
        },
      },
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { nioma?: unknown }).nioma
  })

  it('renders markdown by default and can switch back to source', async () => {
    renderDom(<PreviewPane tab={generatedPreviewTab('s1', 'handoff.md')} onClose={() => {}} />)

    // 默认渲染视图：标题与加粗是真实排版，而不是带标记符号的源码。
    expect(await screen.findByRole('heading', { name: '交接标题' })).toBeTruthy()
    expect(screen.getByText('加粗').tagName).toBe('STRONG')

    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    const pre = document.querySelector('.file-preview-body')
    expect(pre?.textContent).toContain('# 交接标题')
    expect(screen.queryByRole('heading', { name: '交接标题' })).toBeNull()
  })

  it('keeps non-markdown text files in the plain code view', async () => {
    renderDom(<PreviewPane tab={generatedPreviewTab('s1', 'notes.txt')} onClose={() => {}} />)

    await waitFor(() => expect(document.querySelector('.file-preview-body')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '渲染' })).toBeNull()
    expect(screen.queryByRole('button', { name: '源码' })).toBeNull()
  })

  it('offers open / reveal / copy as header buttons', async () => {
    const write = vi.fn(async () => undefined)
    const openGenerated = vi.fn(async () => undefined)
    const openGeneratedInFileManager = vi.fn(async () => undefined)
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        agent: { poll: vi.fn(async () => []) },
        attachments: {
          readGenerated: vi.fn(async (_sessionId: string, path: string) => ({
            path,
            content: '# 交接标题\n\n正文',
            truncated: false,
            binary: false,
          })),
          openGenerated,
          openGeneratedInFileManager,
        },
        clipboard: { write },
      },
    })
    renderDom(<PreviewPane tab={generatedPreviewTab('s1', 'handoff.md')} onClose={() => {}} />)

    await screen.findByRole('heading', { name: '交接标题' })

    // 生成文件头部平铺：系统打开、定位、复制（可点）。
    fireEvent.click(screen.getByRole('button', { name: '系统打开' }))
    await waitFor(() => expect(openGenerated).toHaveBeenCalledWith('s1', 'handoff.md'))
    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    await waitFor(() =>
      expect(openGeneratedInFileManager).toHaveBeenCalledWith('s1', 'handoff.md'),
    )
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('# 交接标题\n\n正文'))
  })
})
