import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { attachmentPreviewTab, generatedPreviewTab, projectPreviewTab } from '../atoms/preview-atoms'
import { PreviewTabStrip } from './PreviewTabs'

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
