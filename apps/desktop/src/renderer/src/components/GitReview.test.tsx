// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { GitFileDiff } from '@nioma/protocol'
import { GitReview } from './GitReview'

afterEach(() => {
  cleanup()
  document.getElementById('git-review-host')?.remove()
})

function diff(path: string): GitFileDiff {
  return {
    path,
    staged: false,
    patch: `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
    truncated: false,
    binary: false,
    additions: 1,
    deletions: 1,
  }
}

function Harness({ path, value }: { path: string; value: GitFileDiff | null }) {
  const [split, setSplit] = useState(false)
  return (
    <GitReview
      path={path}
      staged={false}
      diff={value}
      split={split}
      onSplitChange={setSplit}
      disabled={false}
      apply={() => undefined}
      close={() => undefined}
    />
  )
}

it('keeps the split layout and review panel mounted while switching files', () => {
  const host = document.createElement('div')
  host.id = 'git-review-host'
  document.body.append(host)
  const view = render(<Harness path="a.ts" value={diff('a.ts')} />)
  fireEvent.click(screen.getByText('左右对比'))
  expect(screen.getByRole('button', { name: '切换到统一视图' })).toBeTruthy()
  // 新文件补丁还没返回时传 null：面板不卸载，左右对比状态也不重置。
  view.rerender(<Harness path="b.ts" value={null} />)
  expect(screen.getByTitle('b.ts')).toBeTruthy()
  expect(screen.getByRole('button', { name: '切换到统一视图' })).toBeTruthy()
  expect(document.getElementById('git-review-host')?.textContent).toContain('b.ts')
})

it('draws the heat bar and jumps the review pane on click and keyboard', () => {
  const host = document.createElement('div')
  host.id = 'git-review-host'
  document.body.append(host)
  const patch = '@@ -1,5 +1,5 @@\n one\n two\n three\n-old\n+new\n'
  render(<Harness path="a.ts" value={{ ...diff('a.ts'), patch }} />)
  const bar = screen.getByRole('scrollbar', { name: '改动位置概览' })
  expect(bar.querySelectorAll('.review-heat-cell.is-del').length).toBe(1)
  expect(bar.querySelectorAll('.review-heat-cell.is-add').length).toBe(1)

  const code = document.getElementById('review-code')!
  Object.defineProperty(code, 'scrollHeight', { configurable: true, value: 1000 })
  Object.defineProperty(code, 'clientHeight', { configurable: true, value: 200 })
  code.scrollTop = 0
  bar.getBoundingClientRect = () => ({
    top: 0, height: 100, left: 0, right: 14, bottom: 100, width: 14, x: 0, y: 0, toJSON: () => ({}),
  })
  // jsdom 没有 PointerEvent，用同名事件的 MouseEvent 触发 React 的 pointerdown。
  act(() => {
    bar.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientY: 50, button: 0 }))
  })
  expect(code.scrollTop).toBe(400)
  expect(bar.querySelector('.review-heat-view')).not.toBeNull()

  fireEvent.keyDown(bar, { key: 'Home' })
  expect(code.scrollTop).toBe(0)
  fireEvent.keyDown(bar, { key: 'End' })
  expect(code.scrollTop).toBe(800)
})
