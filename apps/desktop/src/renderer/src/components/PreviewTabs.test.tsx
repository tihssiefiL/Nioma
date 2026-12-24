// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render as renderDom, screen, waitFor } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { attachmentPreviewTab, generatedPreviewTab, projectPreviewTab, workspacePreviewTab } from '../atoms/preview-atoms'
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

describe('PreviewPane rendering', () => {
  it('loads extensionless attachment images from the media protocol and handles missing files', async () => {
    window.nioma.attachments.preview = vi.fn(async () => ({
      attachment: { id: 'a1', name: 'shot', mimeType: 'image/png', size: 42, createdAt: 1,
        source: 'paste' as const, kind: 'image' as const },
      media: { kind: 'image' as const, mimeType: 'image/png' },
      truncated: false,
    }))
    renderDom(<PreviewPane tab={attachmentPreviewTab('s1', 'a1', 'shot')} onClose={() => {}} />)
    const image = await screen.findByRole('img')
    expect(image.getAttribute('src')).toBe('nioma-media://attachment/s1/a1')
    fireEvent.error(image)
    expect(screen.getByText('无法预览这个文件')).toBeTruthy()
  })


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

  it('通用会话工作目录的报告经 session.readWorkspaceFile 读取并渲染', async () => {
    const readWorkspaceFile = vi.fn(async (_sessionId: string, path: string) => ({
      path: `/tmp/workspaces/general/s1/${path}`,
      text: '# 依赖报告\n\nlodash 命中 CVE-2021-23337。',
    }))
    const base = window.nioma as unknown as Record<string, unknown>
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: { ...(base as object), session: { readWorkspaceFile } },
    })

    renderDom(
      <PreviewPane tab={workspacePreviewTab('s1', 'dependency-report.md')} onClose={() => {}} />,
    )
    expect(await screen.findByRole('heading', { name: '依赖报告' })).toBeTruthy()
    expect(readWorkspaceFile).toHaveBeenCalledWith('s1', 'dependency-report.md')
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

describe('PreviewPane html page preview', () => {
  function mockProject(pageUrl: (projectId: string, path: string) => Promise<string>): void {
    Object.defineProperty(window, 'nioma', {
      configurable: true,
      writable: true,
      value: {
        agent: { poll: vi.fn(async () => []) },
        files: {
          read: vi.fn(async (_projectId: string, path: string) => ({
            path,
            content: '<h1>页面</h1>',
            truncated: false,
            binary: false,
          })),
          pageUrl,
        },
      },
    })
  }

  afterEach(() => {
    cleanup()
    delete (window as { nioma?: unknown }).nioma
  })

  it('starts on source and mounts a sandboxed iframe only after choosing 页面', async () => {
    const pageUrl = vi.fn(async () => 'nioma-page://token/demo.html')
    mockProject(pageUrl)
    renderDom(<PreviewPane tab={projectPreviewTab('p1', 'demo/index.html')} onClose={() => {}} />)

    await waitFor(() => expect(document.querySelector('.file-preview-body')).not.toBeNull())
    // 默认仍是源码：点开 .html 多数时候是为了读代码，页面视图按需加载。
    expect(document.querySelector('.preview-page-frame')).toBeNull()
    expect(pageUrl).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '页面' }))
    await waitFor(() => expect(document.querySelector('.preview-page-frame')).not.toBeNull())

    const frame = document.querySelector('.preview-page-frame')
    expect(pageUrl).toHaveBeenCalledWith('p1', 'demo/index.html')
    expect(frame?.getAttribute('src')).toBe('nioma-page://token/demo.html')
    // 页面与应用不同源：脚本可跑，但拿不到 window.nioma，也不能弹窗。
    expect(frame?.getAttribute('sandbox')).toBe(
      'allow-scripts allow-same-origin allow-forms allow-modals',
    )
    expect(frame?.getAttribute('sandbox')).not.toContain('allow-popups')

    fireEvent.click(screen.getByRole('button', { name: '源码' }))
    expect(document.querySelector('.preview-page-frame')).toBeNull()
    expect(document.querySelector('.file-preview-body')).not.toBeNull()
  })

  it('refetches the page url when 重读 is pressed in page view', async () => {
    const pageUrl = vi
      .fn<(_projectId: string, path: string) => Promise<string>>()
      .mockResolvedValueOnce('nioma-page://first/index.html')
      .mockResolvedValueOnce('nioma-page://second/index.html')
    mockProject(pageUrl)
    renderDom(<PreviewPane tab={projectPreviewTab('p1', 'index.html')} onClose={() => {}} />)

    await waitFor(() => expect(document.querySelector('.file-preview-body')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '页面' }))
    await waitFor(() =>
      expect(document.querySelector('.preview-page-frame')?.getAttribute('src')).toBe(
        'nioma-page://first/index.html',
      ),
    )

    // token 会过期：重读必须换一个新地址，而不是复用旧 iframe。
    fireEvent.click(screen.getByRole('button', { name: '重读' }))
    await waitFor(() =>
      expect(document.querySelector('.preview-page-frame')?.getAttribute('src')).toBe(
        'nioma-page://second/index.html',
      ),
    )
  })

  it('keeps svg and xml in the source view without a page toggle', async () => {
    mockProject(vi.fn(async () => 'nioma-page://token/x.svg'))
    renderDom(<PreviewPane tab={projectPreviewTab('p1', 'assets/logo.svg')} onClose={() => {}} />)

    await waitFor(() => expect(document.querySelector('.file-preview-body')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '页面' })).toBeNull()
  })
})
