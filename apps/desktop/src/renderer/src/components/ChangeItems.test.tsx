import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ChangedFile } from '@nioma/protocol'
import { ChangeItems } from './ChangeItems'

const changes: ChangedFile[] = [
  { path: '/proj/src/main.ts', added: 5, removed: 2 },
  { path: '/proj/src/lib/util.ts', added: 3, removed: 1 },
  { path: '/proj/README.md', added: 2, removed: 0, isNew: true },
]

function render(items: ChangedFile[], rootPath?: string): string {
  return renderToStaticMarkup(
    <ChangeItems
      turnId="turn-1"
      changes={items}
      reverting={null}
      disabled={false}
      onRevert={() => {}}
      rootPath={rootPath}
    />,
  )
}

describe('ChangeItems', () => {
  it('renders dir rows with aggregated stats and expanded children by default', () => {
    const html = render(changes, '/proj')
    expect(html).toContain('class="change-dir-item"')
    expect(html).toContain('class="change-dir-line"')
    expect(html).toContain('title="src">src</span>')
    expect(html).toContain('aria-expanded="true"')
    // src 汇总：+8 -3；lib 汇总：+3 -1
    expect(html).toContain('<span class="change-add">+8</span>')
    expect(html).toContain('<span class="change-del">-3</span>')
    expect(html).toContain('class="changes-list change-children"')
  })

  it('keeps file rows contract: basename label, absolute title/aria-label, revert button', () => {
    const html = render(changes, '/proj')
    expect(html).toContain('class="change-item"')
    expect(html).toContain('title="/proj/src/main.ts"')
    expect(html).toContain('查看 /proj/src/main.ts 的改动内容')
    expect(html).toContain('<span class="change-path-label">main.ts</span>')
    expect(html).toContain('>撤销</button>')
    expect(html).toContain('新增')
    // 目录/文件共用项目树同款 FileIcon（目录开口黄、ts 文件蓝），子级靠引导线缩进
    expect(html).toContain('class="tree-icon"')
    expect(html).toContain('#e8b339')
    expect(html).toContain('stroke="#3178c6"')
  })

  it('shows reverted badge instead of revert button', () => {
    const html = render([{ path: '/proj/src/main.ts', added: 5, removed: 2, reverted: true }], '/proj')
    expect(html).toContain('class="change-reverted"')
    expect(html).toContain('已撤销')
    expect(html).not.toContain('class="change-revert"')
  })

  it('renders root-level files without dir wrapper', () => {
    const html = render([{ path: '/proj/README.md', added: 1, removed: 0 }], '/proj')
    expect(html).not.toContain('change-dir-item')
    expect(html).toContain('<span class="change-path-label">README.md</span>')
  })
})