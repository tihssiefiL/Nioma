import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { getDefaultStore } from 'jotai'
import type { ProjectInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import {
  ConversationFiles,
  attachmentIconName,
  formatBytes,
} from './ConversationFiles'
import { FilesTab } from './FilesTab'

/**
 * FilesTab / ConversationFiles 的渲染级基线。
 *
 * 用 SSR 而不是交互测试：这两个 Tab 的数据都在 useEffect 里拉，SSR 不执行副作用，
 * 正好锁住「没有项目 / 没有会话 / 空列表」这几种初始状态与类名契约 —— 也正是
 * 拆分搬移时最容易被改坏、又最难靠 smoke 发现的部分。
 */

const project: ProjectInfo = {
  id: 'p1',
  name: 'Demo',
  root: '/tmp/demo',
  createdAt: 1,
  updatedAt: 1,
}

function seed(atoms: { project?: ProjectInfo | null; session?: string | null }): void {
  const store = getDefaultStore()
  store.set(projectsAtom, atoms.project ? [atoms.project] : [])
  store.set(activeProjectIdAtom, atoms.project?.id ?? null)
  store.set(activeSessionIdAtom, atoms.session ?? null)
}

describe('FilesTab', () => {
  it('asks for a project before showing a tree', () => {
    seed({ project: null })
    const html = renderToStaticMarkup(<FilesTab />)
    expect(html).toContain('左侧选择一个项目')
  })

  it('renders the tree shell and the context hint for a bound project', () => {
    seed({ project })
    const html = renderToStaticMarkup(<FilesTab />)

    // 副作用不在 SSR 里跑，所以这是「拿到项目但还没拉到树」的真实初始态。
    expect(html).toContain('项目文件')
    expect(html).toContain('项目为空')
    expect(html).toContain('file-tree')
    // 常驻上下文说明与操作按钮必须存在：搬移时最容易把这几块丢掉。
    expect(html).toContain('side-hint')
    expect(html).toContain('＋ 新建文件')
    // 项目根目录的打开入口固定在标题行：目录树里没有「根」这一行可点。
    expect(html).toContain('项目文件夹：Demo')
    expect(html).not.toContain('左侧选择一个项目')
  })
})

describe('ConversationFiles', () => {
  it('explains the three groups and asks for a session', () => {
    seed({ project })
    const html = renderToStaticMarkup(<ConversationFiles />)

    expect(html).toContain('选择或创建会话后，这里会显示附件。')
  })

  it('keeps the three group headings for a bound session', () => {
    seed({ project, session: 's1' })
    const html = renderToStaticMarkup(<ConversationFiles />)

    // 上传件 / 路径引用 / 临时生成文件：三组是这块的骨架，缺一组就是回归。
    expect(html).toContain('上传')
    expect(html).toContain('引用')
    expect(html).toContain('临时生成文件')
    expect(html).toContain('conversation-files')
    expect(html).toContain('把文件夹或大文件拖到这里')
  })
})

describe('side panel helpers', () => {
  it('formats byte sizes used by the attachment rows', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toContain('KB')
  })

  it('picks an icon name per attachment kind', () => {
    const image = attachmentIconName({
      id: 'a1',
      name: 'shot.png',
      mimeType: 'image/png',
      size: 1,
      kind: 'image',
      source: 'upload',
      createdAt: 1,
    })
    const file = attachmentIconName({
      id: 'a2',
      name: 'notes.md',
      mimeType: 'text/markdown',
      size: 1,
      kind: 'file',
      source: 'upload',
      createdAt: 1,
    })
    expect(image).not.toBe(file)
  })
})
