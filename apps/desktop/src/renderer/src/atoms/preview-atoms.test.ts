import { describe, expect, it } from 'vitest'
import type { FileNode } from '@nioma/protocol'
import {
  attachmentPreviewTab,
  closePreviewTab,
  isPreviewInScope,
  previewContextKey,
  visiblePreviewTabs,
  collectFilePaths,
  fileBaseName,
  generatedPreviewTab,
  nextActivePreviewId,
  openPreviewTab,
  projectPreviewTab,
  removePreviewTabs,
} from './preview-atoms'

describe('preview tab identity', () => {
  it('derives a stable id per target so the same file focuses one tab', () => {
    expect(projectPreviewTab('p1', 'docs/a.md').id).toBe(projectPreviewTab('p1', 'docs/a.md').id)
    expect(projectPreviewTab('p1', 'docs/a.md').id).not.toBe(projectPreviewTab('p2', 'docs/a.md').id)
    expect(projectPreviewTab('p1', 'docs/a.md').id).not.toBe(
      generatedPreviewTab('s1', 'docs/a.md').id,
    )
    expect(attachmentPreviewTab('s1', 'a1', 'a.md').id).not.toBe(
      attachmentPreviewTab('s1', 'a2', 'a.md').id,
    )
  })

  it('titles project and generated tabs with the file name and keeps the full path as label', () => {
    const tab = projectPreviewTab('p1', 'docs/guide/setup.md')
    expect(tab.title).toBe('setup.md')
    expect(tab.label).toBe('docs/guide/setup.md')
    expect(tab.kind).toBe('project')
    expect(fileBaseName('C:\\proj\\README.md')).toBe('README.md')
  })
})

describe('openPreviewTab', () => {
  it('appends new targets in click order', () => {
    const first = projectPreviewTab('p1', 'a.md')
    const second = generatedPreviewTab('s1', 'b.txt')
    const tabs = openPreviewTab(openPreviewTab([], first), second)
    expect(tabs.map((tab) => tab.id)).toEqual([first.id, second.id])
  })

  it('refreshes metadata in place instead of stacking a duplicate', () => {
    const original = attachmentPreviewTab('s1', 'a1', 'old-name.txt')
    const renamed = attachmentPreviewTab('s1', 'a1', 'new-name.txt')
    const tabs = openPreviewTab([original], renamed)
    expect(tabs).toHaveLength(1)
    expect(tabs[0]!.title).toBe('new-name.txt')
  })
})

describe('closePreviewTab', () => {
  it('removes only the requested tab', () => {
    const a = projectPreviewTab('p1', 'a.md')
    const b = projectPreviewTab('p1', 'b.md')
    expect(closePreviewTab([a, b], a.id)).toEqual([b])
  })

  it('returns the same array when the tab is already gone', () => {
    const tabs = [projectPreviewTab('p1', 'a.md')]
    expect(closePreviewTab(tabs, 'missing')).toBe(tabs)
  })
})

describe('nextActivePreviewId', () => {
  const a = projectPreviewTab('p1', 'a.md')
  const b = projectPreviewTab('p1', 'b.md')

  it('keeps the active tab while it still exists', () => {
    expect(nextActivePreviewId([a, b], a.id)).toBe(a.id)
  })

  it('falls back to the most recent remaining tab', () => {
    expect(nextActivePreviewId([a, b], null)).toBe(b.id)
    expect(nextActivePreviewId([a], b.id)).toBe(a.id)
  })

  it('returns null so the panel shows the fixed tab when nothing is left', () => {
    expect(nextActivePreviewId([], a.id)).toBeNull()
  })
})

describe('removePreviewTabs', () => {
  it('drops tabs whose target disappeared and keeps the rest', () => {
    const keep = projectPreviewTab('p1', 'keep.md')
    const gone = projectPreviewTab('p1', 'gone.md')
    const next = removePreviewTabs([keep, gone], (tab) => tab.path !== 'gone.md')
    expect(next).toEqual([keep])
  })

  it('returns the same array when every tab survives', () => {
    const tabs = [projectPreviewTab('p1', 'a.md')]
    expect(removePreviewTabs(tabs, () => true)).toBe(tabs)
  })

  it('prunes only dead targets inside the current project, keeping other projects', () => {
    const alive = projectPreviewTab('p1', 'keep.md')
    const dead = projectPreviewTab('p1', 'gone.md')
    const foreignAlive = projectPreviewTab('p2', 'other.md')
    const alivePaths = new Set(['keep.md'])
    const next = removePreviewTabs(
      [alive, dead, foreignAlive],
      (tab) => !(tab.kind === 'project' && tab.projectId === 'p1' && !alivePaths.has(tab.path ?? '')),
    )
    // 另一个项目名下的标签不参与本次校验，原样保留。
    expect(next).toEqual([alive, foreignAlive])
  })

  it('prunes only dead attachments of the current session', () => {
    const live = attachmentPreviewTab('s1', 'a1', 'a.png')
    const dead = attachmentPreviewTab('s1', 'a2', 'b.png')
    const foreignLive = generatedPreviewTab('s2', 'out.txt')
    const liveIds = new Set(['a1'])
    const next = removePreviewTabs(
      [live, dead, foreignLive],
      (tab) =>
        tab.kind !== 'attachment' ||
        tab.sessionId !== 's1' ||
        liveIds.has(tab.attachmentId ?? ''),
    )
    expect(next).toEqual([live, foreignLive])
  })
})

describe('preview scope', () => {
  const projectTab = projectPreviewTab('p1', 'docs/a.md')
  const foreignProjectTab = projectPreviewTab('p2', 'docs/a.md')
  const attachmentTab = attachmentPreviewTab('s1', 'a1', 'shot.png')
  const otherSessionTab = attachmentPreviewTab('s2', 'a2', 'old.png')

  it('isPreviewInScope agrees with the filtered list', () => {
    const scope = { mode: 'agent' as const, projectId: 'p1', sessionId: 's1' }
    expect(isPreviewInScope(projectTab, scope)).toBe(true)
    expect(isPreviewInScope(foreignProjectTab, scope)).toBe(false)
    expect(visiblePreviewTabs([projectTab], scope)).toEqual([projectTab])
  })

  it('shows only the active project’s files and the active session’s files', () => {
    const visible = visiblePreviewTabs([projectTab, foreignProjectTab, attachmentTab, otherSessionTab], {
      mode: 'agent',
      projectId: 'p1',
      sessionId: 's1',
    })
    expect(visible).toEqual([projectTab, attachmentTab])
  })

  it('hides project tabs in chat mode because there is no project file entry', () => {
    const visible = visiblePreviewTabs([projectTab, attachmentTab], {
      mode: 'chat',
      projectId: 'p1',
      sessionId: 's1',
    })
    expect(visible).toEqual([attachmentTab])
  })

  it('keeps project tabs when no project is selected instead of dropping them', () => {
    const tabs = [projectTab, attachmentTab]
    expect(visiblePreviewTabs(tabs, { mode: 'agent', projectId: null, sessionId: 's1' })).toEqual([
      attachmentTab,
    ])
    // 标签本身没有被删除，切回原来的项目仍然能看到。
    expect(tabs).toHaveLength(2)
  })

  it('keys the context by mode, project and session so each scope remembers its own tab', () => {
    const a = previewContextKey({ mode: 'agent', projectId: 'p1', sessionId: 's1' })
    const b = previewContextKey({ mode: 'agent', projectId: 'p2', sessionId: 's1' })
    const c = previewContextKey({ mode: 'agent', projectId: 'p1', sessionId: 's2' })
    expect(new Set([a, b, c]).size).toBe(3)
  })
})

describe('collectFilePaths', () => {
  const tree: FileNode[] = [
    { name: 'docs', path: 'docs', type: 'dir', children: [{ name: 'a.md', path: 'docs/a.md', type: 'file' }] },
    { name: 'README.md', path: 'README.md', type: 'file' },
  ]

  it('flattens only file paths so directory rows never keep a preview alive', () => {
    const paths = collectFilePaths(tree)
    expect([...paths].sort()).toEqual(['README.md', 'docs/a.md'])
  })
})
