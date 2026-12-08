import { describe, expect, it } from 'vitest'
import type { ChangedFile } from '@nioma/protocol'
import { changedFilePreviewTab, type ChangePreviewContext } from './change-preview'

function file(path: string): ChangedFile {
  return { path, added: 1, removed: 0 }
}

const context: ChangePreviewContext = {
  projectId: 'p1',
  projectRoot: '/tmp/demo',
  sessionId: 's1',
  generatedRoot: '/home/u/.nioma/sessions/s1/generated',
}

describe('changedFilePreviewTab', () => {
  it('maps a project file to a project tab with the relative path', () => {
    const tab = changedFilePreviewTab(file('/tmp/demo/src/main.ts'), context)
    expect(tab?.kind).toBe('project')
    expect(tab?.projectId).toBe('p1')
    expect(tab?.path).toBe('src/main.ts')
    expect(tab?.title).toBe('main.ts')
  })

  it('maps a generated file to a generated tab scoped to the session', () => {
    const tab = changedFilePreviewTab(
      file('/home/u/.nioma/sessions/s1/generated/session-handoff.md'),
      context,
    )
    expect(tab?.kind).toBe('generated')
    expect(tab?.sessionId).toBe('s1')
    expect(tab?.path).toBe('session-handoff.md')
  })

  it('returns null outside both roots so the caller falls back to the diff', () => {
    expect(changedFilePreviewTab(file('/elsewhere/a.ts'), context)).toBeNull()
    // 前缀相似但不是同一个目录：不能误归类。
    expect(changedFilePreviewTab(file('/tmp/demo-other/a.ts'), context)).toBeNull()
  })

  it('returns null when the roots are not known yet', () => {
    expect(
      changedFilePreviewTab(file('/tmp/demo/src/main.ts'), {
        projectId: null,
        sessionId: null,
      }),
    ).toBeNull()
    expect(
      changedFilePreviewTab(file('/home/u/.nioma/sessions/s1/generated/a.md'), {
        ...context,
        generatedRoot: null,
      }),
    ).toBeNull()
  })

  it('normalizes windows separators and trailing slashes on both sides', () => {
    const tab = changedFilePreviewTab(file('C:\\repo\\demo\\src\\main.ts'), {
      ...context,
      projectRoot: 'C:\\repo\\demo\\',
    })
    expect(tab?.kind).toBe('project')
    expect(tab?.path).toBe('src/main.ts')
  })
})