// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
