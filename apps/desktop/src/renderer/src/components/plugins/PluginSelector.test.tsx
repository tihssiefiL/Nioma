// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { PluginInfo, PluginManifest } from '@nioma/protocol'
import { PluginSelector } from './PluginSelector'

function manifest(over: Partial<PluginManifest> & { id: string; name: string }): PluginManifest {
  return { schemaVersion: 1, version: '1.0.0', description: `${over.name} 描述`, ...over }
}

function plugin(over: {
  id: string
  name: string
  status: PluginInfo['status']
  commands?: PluginInfo['capabilities']['commands']
}): PluginInfo {
  return {
    manifest: manifest({ id: over.id, name: over.name }),
    source: 'local',
    status: over.status,
    enabled: over.status === 'enabled' || over.status === 'unconfigured',
    activeVersion: '1.0.0',
    installedVersions: ['1.0.0'],
    installedAt: 1,
    updatedAt: 1,
    missingConfig: over.status === 'unconfigured' ? ['token'] : [],
    capabilities: {
      skills: [],
      commands: over.commands ?? [],
      mcpServers: [],
    },
    projectOverrides: {},
  }
}

const codeReview = plugin({
  id: 'com.nioma.code-review',
  name: '代码审查',
  status: 'enabled',
  commands: [
    { name: 'review', title: '审查当前改动', description: '审查 git diff', entry: 'commands/review.md' },
  ],
})

const weekly = plugin({
  id: 'com.acme.weekly',
  name: '周报助手',
  status: 'disabled',
  commands: [{ name: 'weekly', title: '生成本周周报', entry: 'commands/weekly.md' }],
})

afterEach(cleanup)

describe('PluginSelector', () => {
  it('opens the popover and reports checked plugin ids through onSelect', () => {
    const onSelect = vi.fn()
    render(
      <PluginSelector
        plugins={[codeReview, weekly]}
        pins={[]}
        onSelect={onSelect}
        onInsertCommand={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /插件/ }))
    const dialog = screen.getByRole('dialog', { name: '指定插件' })
    fireEvent.click(within(dialog).getByLabelText('代码审查'))
    expect(onSelect).toHaveBeenCalledWith(['com.nioma.code-review'])
  })

  it('shows the pin count, checks pinned plugins and removes on uncheck', () => {
    const onSelect = vi.fn()
    render(
      <PluginSelector
        plugins={[codeReview, weekly]}
        pins={['com.nioma.code-review', 'com.acme.weekly']}
        onSelect={onSelect}
        onInsertCommand={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: /插件 · 2/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /插件 · 2/ }))
    const dialog = screen.getByRole('dialog', { name: '指定插件' })
    expect((within(dialog).getByLabelText('代码审查') as HTMLInputElement).checked).toBe(true)
    expect((within(dialog).getByLabelText('周报助手') as HTMLInputElement).checked).toBe(true)
    // 未启用插件在列表中标记，仍可被指定为本会话生效。
    expect(within(dialog).getByText('未启用')).toBeTruthy()

    fireEvent.click(within(dialog).getByLabelText('代码审查'))
    expect(onSelect).toHaveBeenCalledWith(['com.acme.weekly'])
  })

  it('lists commands of effective plugins and inserts the clicked one', () => {
    const onInsertCommand = vi.fn()
    render(
      <PluginSelector
        plugins={[codeReview, weekly]}
        pins={[]}
        onSelect={vi.fn()}
        onInsertCommand={onInsertCommand}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /插件/ }))
    const dialog = screen.getByRole('dialog', { name: '指定插件' })
    // 已启用的代码审查提供 /review；未启用且未指定的周报不提供 /weekly。
    const review = within(dialog).getByRole('button', { name: '插入指令 /review' })
    expect(within(dialog).queryByRole('button', { name: '插入指令 /weekly' })).toBeNull()
    expect(within(dialog).getByText('审查当前改动 · 代码审查')).toBeTruthy()

    fireEvent.click(review)
    expect(onInsertCommand).toHaveBeenCalledWith('review')
    // 点击指令后收起弹层，焦点交回输入区。
    expect(screen.queryByRole('dialog', { name: '指定插件' })).toBeNull()
  })

  it('makes a pinned disabled plugin effective and exposes its commands', () => {
    render(
      <PluginSelector
        plugins={[codeReview, weekly]}
        pins={['com.acme.weekly']}
        onSelect={vi.fn()}
        onInsertCommand={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /插件 · 1/ }))
    const dialog = screen.getByRole('dialog', { name: '指定插件' })
    expect(within(dialog).getByRole('button', { name: '插入指令 /weekly' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: '插入指令 /review' })).toBeTruthy()
  })

  it('warns about unknown pins and handles an empty plugin list', () => {
    const { rerender } = render(
      <PluginSelector
        plugins={[]}
        pins={['com.missing']}
        onSelect={vi.fn()}
        onInsertCommand={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /插件 · 1/ }))
    expect(screen.getByText(/还没有可用插件/)).toBeTruthy()
    expect(screen.getByText(/1 个已指定插件不在列表中（com\.missing）/)).toBeTruthy()
    expect(screen.getByText(/没有提供快捷指令/)).toBeTruthy()

    rerender(
      <PluginSelector
        plugins={[codeReview]}
        pins={[]}
        busy
        onSelect={vi.fn()}
        onInsertCommand={vi.fn()}
      />,
    )
    expect((screen.getByRole('button', { name: /^插件$/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})
