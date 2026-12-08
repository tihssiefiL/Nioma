// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render as renderDom, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ChangedFile } from '@nioma/protocol'
import { ChangeItems } from './ChangeItems'

afterEach(cleanup)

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

describe('ChangeItems file row interactions', () => {
  function renderInteractive(onOpenFile?: (file: ChangedFile) => boolean) {
    return renderDom(
      <ChangeItems
        turnId="turn-1"
        changes={changes}
        reverting={null}
        disabled={false}
        onRevert={() => {}}
        rootPath="/proj"
        onOpenFile={onOpenFile}
      />,
    )
  }

  it('opens the file in the panel instead of expanding the diff', () => {
    const opened: string[] = []
    const { container } = renderInteractive((file) => {
      opened.push(file.path)
      return true
    })

    fireEvent.click(screen.getByLabelText('在面板打开 /proj/src/main.ts'))
    expect(opened).toEqual(['/proj/src/main.ts'])
    expect(container.querySelector('.change-diff')).toBeNull()
    expect(container.querySelector('.change-diff-empty')).toBeNull()
  })

  it('falls back to the inline diff when the path cannot be resolved', () => {
    const { container } = renderInteractive(() => false)

    fireEvent.click(screen.getByLabelText('在面板打开 /proj/src/main.ts'))
    // main.ts 没有保存 diff：回退后展开的是「只记录行数」的说明。
    expect(container.querySelector('.change-diff-empty')).not.toBeNull()
    expect(screen.getByLabelText('收起 /proj/src/main.ts 的改动内容')).toBeTruthy()
  })

  it('keeps the caret as the diff toggle without opening the panel', () => {
    const onOpenFile = vi.fn(() => true)
    const { container } = renderInteractive(onOpenFile)

    fireEvent.click(screen.getByLabelText('查看 /proj/src/main.ts 的改动内容'))
    expect(onOpenFile).not.toHaveBeenCalled()
    expect(container.querySelector('.change-diff-empty')).not.toBeNull()
  })

  it('toggles the inline diff from the +/- stats without opening the panel', () => {
    const onOpenFile = vi.fn(() => true)
    const { container } = renderInteractive(onOpenFile)

    const stats = screen.getByLabelText('查看改动内容（+5 -2）')
    fireEvent.click(stats)
    expect(onOpenFile).not.toHaveBeenCalled()
    expect(container.querySelector('.change-diff-empty')).not.toBeNull()
    expect(stats.getAttribute('aria-expanded')).toBe('true')

    // 再点一次收起，回到初始状态。
    fireEvent.click(screen.getByLabelText('收起改动内容（+5 -2）'))
    expect(container.querySelector('.change-diff-empty')).toBeNull()
  })

  it('renders the row-end menu only when the file resolves to a target', () => {
    const { rerender } = renderDom(
      <ChangeItems
        turnId="turn-1"
        changes={changes}
        reverting={null}
        disabled={false}
        onRevert={() => {}}
        rootPath="/proj"
        onFileMenu={() => [
          { id: 'open', label: '用系统程序打开', onSelect: () => {} },
          { id: 'reveal', label: '在文件管理器中显示', onSelect: () => {} },
        ]}
      />,
    )

    // 可归类：行尾菜单在，入口两项都在。
    const trigger = screen.getByLabelText('main.ts 的更多操作')
    fireEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: '用系统程序打开' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '在文件管理器中显示' })).toBeTruthy()

    // 归类不出来：菜单不渲染，而不是留一个空按钮。
    rerender(
      <ChangeItems
        turnId="turn-1"
        changes={changes}
        reverting={null}
        disabled={false}
        onRevert={() => {}}
        rootPath="/proj"
        onFileMenu={() => []}
      />,
    )
    expect(screen.queryByLabelText('main.ts 的更多操作')).toBeNull()
  })
})