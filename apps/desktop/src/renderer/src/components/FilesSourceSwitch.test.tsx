import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { clampFilesSourceView } from '../atoms/ui-atoms'
import { FilesSourceSwitch } from './FilesSourceSwitch'

/**
 * 文件面板来源切换的渲染级基线。
 *
 * 用 SSR 锁住两块内容：两个 tab 都要出现、aria-selected 只落在当前选中项。
 * 堆叠布局改成 switch 后，这是最容易被改坏的外观契约。
 */

describe('FilesSourceSwitch', () => {
  it('marks the active source and exposes both options', () => {
    const html = renderToStaticMarkup(
      <FilesSourceSwitch value="project" onChange={() => {}} />,
    )
    expect(html).toContain('项目文件')
    expect(html).toContain('对话文件')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('aria-selected="false"')
    expect(html).toContain('files-source-switch')
  })

  it('flips the active state for the conversation view', () => {
    const html = renderToStaticMarkup(
      <FilesSourceSwitch value="conversation" onChange={() => {}} />,
    )
    // aria-selected 出现两次：第二次（对话文件）应为选中态。
    const selected = html.match(/aria-selected="(true|false)"/g) ?? []
    expect(selected).toEqual(['aria-selected="false"', 'aria-selected="true"'])
  })
})

describe('clampFilesSourceView', () => {
  it('falls back to project files for corrupted or unknown values', () => {
    expect(clampFilesSourceView('project')).toBe('project')
    expect(clampFilesSourceView('conversation')).toBe('conversation')
    expect(clampFilesSourceView('all')).toBe('project')
    expect(clampFilesSourceView(null)).toBe('project')
    expect(clampFilesSourceView(undefined)).toBe('project')
  })
})
