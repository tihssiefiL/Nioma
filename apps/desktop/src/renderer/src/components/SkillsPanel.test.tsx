// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ProjectInfo, SkillImportPreview, SkillInfo } from '@nioma/protocol'
import { skillsSnapshotAtom } from '../atoms/skill-atoms'
import { ConfirmHost, NotificationHost } from '../ui'
import { SkillsPanel } from './SkillsPanel'

const demo: SkillInfo = {
  name: 'demo',
  description: '用户技能',
  location: '/home/.nioma/skills/demo/SKILL.md',
  source: 'user',
  global: true,
  usage: null,
  stale: false,
}

const builtin: SkillInfo = {
  name: 'built-in',
  description: '内置技能',
  location: '/app/skills/built-in/SKILL.md',
  source: 'builtin',
  global: true,
  usage: null,
  stale: false,
}

const project: ProjectInfo = {
  id: 'p1',
  name: '项目一',
  root: '/tmp/p1',
  createdAt: 1,
  updatedAt: 1,
}

const preview: SkillImportPreview = {
  name: 'incoming',
  description: '待导入技能',
  body: '# Steps\n1. do it',
  sourcePath: '/tmp/incoming.md',
  conflict: 'none',
}

function installBridge(skillsOverrides: Record<string, unknown> = {}) {
  const setGlobal = vi.fn(async () => undefined)
  const remove = vi.fn(async () => undefined)
  const setMeta = vi.fn(async () => demo)
  const detail = vi.fn(async (name: string) => ({
    info: name === 'built-in' ? builtin : demo,
    content: '---\nname: demo\ndescription: 用户技能\n---\n# Steps\n\n1. audit me',
    body: '# Steps\n\n1. audit me',
    resources: [{ path: 'refs/a.md', size: 10 }],
  }))
  const readResource = vi.fn(async () => '# Guide\n\nresource content')
  const openResource = vi.fn(async () => ({ ok: true, message: '' }))
  const importParse = vi.fn(async () => preview)
  const importInstall = vi.fn(async () => ({ ...demo, name: 'incoming' }))
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      skills: {
        list: vi.fn(async () => [demo, builtin]),
        setGlobal,
        remove,
        importParse,
        importInstall,
        setMeta,
        detail,
        readResource,
        openResource,
        ...skillsOverrides,
      },
      projects: { list: vi.fn(async () => [project]) },
      files: { getPathForFile: vi.fn(() => '/tmp/incoming.md') },
    },
  })
  return { setGlobal, remove, importParse, importInstall, setMeta, detail, readResource, openResource }
}

beforeEach(() => {
  getDefaultStore().set(skillsSnapshotAtom, { skills: [], loaded: false })
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('SkillsPanel library', () => {
  it('lists skills with source badges; builtin is toggleable but not deletable', async () => {
    installBridge()
    render(<SkillsPanel />)

    expect(await screen.findByText('demo')).toBeTruthy()
    expect(screen.getByText('built-in')).toBeTruthy()
    // 来源由分组表达：自己的技能与内置技能各成一节。
    const userGroup = screen.getByRole('region', { name: '我的技能' })
    const builtinGroup = screen.getByRole('region', { name: '内置技能' })
    expect(within(userGroup).getByText('demo')).toBeTruthy()
    expect(within(builtinGroup).getByText('built-in')).toBeTruthy()
    expect(within(userGroup).queryByText('built-in')).toBeNull()
    expect(within(builtinGroup).queryByText('demo')).toBeNull()
    // 内置与用户技能都有全局开关；只有用户技能有删除按钮。
    expect(screen.getByLabelText('全局启用 built-in')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '删除' })).toHaveLength(1)
    expect(within(userGroup).getByRole('button', { name: '删除' })).toBeTruthy()
    expect(within(builtinGroup).queryByRole('button', { name: '删除' })).toBeNull()
  })

  it('keeps an empty user section with import guidance and no delete', async () => {
    installBridge({ list: vi.fn(async () => [builtin]) })
    render(<SkillsPanel />)

    const userGroup = await screen.findByRole('region', { name: '我的技能' })
    expect(within(userGroup).getByText(/还没有自己的技能/)).toBeTruthy()
    expect(within(userGroup).queryByRole('button', { name: '删除' })).toBeNull()
    expect(screen.getByRole('region', { name: '内置技能' })).toBeTruthy()
  })

  it('drops the empty-section hint while filtering', async () => {
    installBridge({ list: vi.fn(async () => [builtin]) })
    render(<SkillsPanel />)
    await screen.findByRole('region', { name: '我的技能' })

    fireEvent.change(screen.getByLabelText('搜索技能'), { target: { value: 'built' } })
    expect(screen.queryByText(/还没有自己的技能/)).toBeNull()
    expect(screen.getByText(/没有匹配的自己的技能/)).toBeTruthy()
  })

  it('toggles global activation through the host', async () => {
    const { setGlobal } = installBridge()
    render(<SkillsPanel />)

    fireEvent.click(await screen.findByLabelText('全局启用 demo'))
    await waitFor(() => expect(setGlobal).toHaveBeenCalledWith('demo', false))
  })

  it('explains what 「未使用」 means next to the label', async () => {
    installBridge()
    render(<SkillsPanel />)
    await screen.findByText('demo')

    const tips = screen.getAllByRole('button', { name: '「未使用」是怎么算的' })
    expect(tips.length).toBeGreaterThan(0)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(tips[0]!)
    const dialog = await screen.findByRole('dialog', { name: '「未使用」是怎么算的' })
    // 说明必须说清计数口径，而不是只说“还没用过”。
    expect(within(dialog).getByText(/skill 工具加载/)).toBeTruthy()
    expect(within(dialog).getByText(/30 天未用/)).toBeTruthy()
  })

  it('deletes a user skill only after the danger confirm', async () => {
    const { remove } = installBridge()
    render(
      <>
        <SkillsPanel />
        <ConfirmHost />
      </>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '删除' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('删除技能 demo')).toBeTruthy()
    // 取消不落任何删除。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(remove).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    const again = await screen.findByRole('dialog')
    fireEvent.click(within(again).getByRole('button', { name: '删除' }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith('demo'))
  })

  it('imports via parse → full-body preview → install', async () => {
    const { importParse, importInstall } = installBridge()
    const { container } = render(<SkillsPanel />)
    await screen.findByText('demo')

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['---\nname: incoming\n---\nbody'], 'incoming.md', {
      type: 'text/markdown',
    })
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => expect(importParse).toHaveBeenCalledWith('/tmp/incoming.md'))
    // 预览默认渲染 markdown：`# Steps` 是标题，不是原样铺开的井号。
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Steps' })).toBeTruthy()
    // 源码视图仍能逐字核对将被注入的正文（prompt 注入审查）。
    fireEvent.click(within(dialog).getByRole('button', { name: '源码' }))
    const source = dialog.querySelector('pre.file-preview-body') as HTMLElement
    expect(source.textContent).toContain('1. do it')
    expect(importInstall).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '确认安装' }))
    await waitFor(() =>
      expect(importInstall).toHaveBeenCalledWith({
        path: '/tmp/incoming.md',
        global: true,
        projectIds: [],
      }),
    )
  })

  it('renders the previewed markdown instead of raw source', async () => {
    installBridge({
      importParse: vi.fn(async () => ({
        ...preview,
        body: '# 排期\n\n| 参数 | 说明 |\n| --- | --- |\n| 仓库 | 本地路径 |',
      })),
    })
    const { container } = render(<SkillsPanel />)
    await screen.findByText('demo')

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['x'], 'incoming.md', { type: 'text/markdown' })] },
    })

    // 管道表格渲染成真表格：技能正文大量用表格列参数，源码视图会把列挤在一起。
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: '排期' })).toBeTruthy()
    expect(within(dialog).getByRole('table')).toBeTruthy()
  })

  it('filters by search query', async () => {
    installBridge()
    render(<SkillsPanel />)
    await screen.findByText('demo')

    fireEvent.change(screen.getByLabelText('搜索技能'), { target: { value: 'built' } })
    expect(screen.queryByText('demo')).toBeNull()
    expect(screen.getByText('built-in')).toBeTruthy()
  })
})
describe('SkillsPanel P2', () => {
  function uploadZip(container: HTMLElement): void {
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['zip-bytes'], 'demo.zip', { type: 'application/zip' })
    fireEvent.change(input, { target: { files: [file] } })
  }

  it('shows the resource listing of a zip preview', async () => {
    installBridge({
      importParse: vi.fn(async () => ({
        ...preview,
        sourcePath: '/incoming/demo.zip',
        resources: [
          { path: 'refs/guide.md', size: 2048 },
          { path: 'data.csv', size: 12 },
        ],
      })),
    })
    const { container } = render(<SkillsPanel />)
    await screen.findByText('demo')

    uploadZip(container)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('伴随资源（2）')).toBeTruthy()
    expect(within(dialog).getByText('refs/guide.md')).toBeTruthy()
    expect(within(dialog).getByText('2.0 KB')).toBeTruthy()
  })

  it('edits category and tags through setMeta', async () => {
    const { setMeta } = installBridge()
    render(<SkillsPanel />)

    fireEvent.click(await screen.findByRole('button', { name: '分类' }))
    expect(await screen.findByText('编辑分类与标签')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('技能分类'), { target: { value: '文档' } })
    fireEvent.change(screen.getByLabelText('技能标签'), { target: { value: 'pdf, ocr' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(setMeta).toHaveBeenCalledWith('demo', { category: '文档', tags: ['pdf', 'ocr'] }),
    )
  })

  it('bulk-migrates legacy skills and skips conflicts', async () => {
    const legacyA: SkillInfo = {
      ...demo,
      name: 'legacy-a',
      source: 'project-legacy',
      location: '/proj-a/.nioma/skills/legacy-a/SKILL.md',
    }
    const legacyB: SkillInfo = {
      ...demo,
      name: 'legacy-b',
      source: 'project-legacy',
      location: '/proj-b/.nioma/skills/legacy-b/SKILL.md',
    }
    const { importInstall } = installBridge({
      list: vi.fn(async () => [demo, legacyA, legacyB]),
      importParse: vi.fn(async (path: string) =>
        path === legacyA.location
          ? { ...preview, name: 'legacy-a', sourcePath: path }
          : { ...preview, name: 'legacy-b', sourcePath: path, conflict: 'user' as const },
      ),
    })
    render(
      <>
        <SkillsPanel />
        <ConfirmHost />
      </>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '一键迁移遗留技能' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('迁移 2 个遗留技能')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '开始迁移' }))

    await waitFor(() => expect(importInstall).toHaveBeenCalledTimes(1))
    expect(importInstall).toHaveBeenCalledWith({ path: legacyA.location, global: true })
  })
})

describe('SkillsPanel detail', () => {
  async function openDemoDetail(): Promise<HTMLElement> {
    const buttons = await screen.findAllByRole('button', { name: '详情' })
    fireEvent.click(buttons[0] as HTMLElement)
    return screen.findByRole('dialog')
  }

  it('renders markdown body with metadata; source view keeps full raw text', async () => {
    const { detail } = installBridge()
    render(<SkillsPanel />)
    const dialog = await openDemoDetail()
    await waitFor(() => expect(detail).toHaveBeenCalledWith('demo'))

    expect(within(dialog).getByText('技能详情：demo')).toBeTruthy()
    // 元信息行。
    expect(within(dialog).getByText('来源')).toBeTruthy()
    expect(within(dialog).getByText('位置')).toBeTruthy()
    // 默认渲染视图：frontmatter 不出现，正文按 markdown 渲染。
    // 常驻目录里也有同名按钮，用 heading 角色限定到正文标题。
    expect(within(dialog).getByRole('heading', { name: 'Steps' })).toBeTruthy()
    expect(within(dialog).getByText('audit me')).toBeTruthy()
    expect(dialog.textContent).not.toContain('name: demo')

    // 源码视图必须展示含 frontmatter 的完整原文（审计保真）。
    fireEvent.click(within(dialog).getByRole('button', { name: '源码' }))
    expect(dialog.textContent).toContain('name: demo')
    expect(dialog.textContent).toContain('audit me')
  })

  it('previews resource content through the host read path', async () => {
    const { readResource } = installBridge()
    render(<SkillsPanel />)
    const dialog = await openDemoDetail()

    fireEvent.click(await within(dialog).findByRole('button', { name: '资源文件（1）' }))
    expect(within(dialog).getByText('refs/a.md')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '查看' }))

    await waitFor(() => expect(readResource).toHaveBeenCalledWith('demo', 'refs/a.md'))
    expect(await within(dialog).findByText('resource content')).toBeTruthy()
    // 返回列表后清单仍在。
    fireEvent.click(within(dialog).getByRole('button', { name: '← 返回资源列表' }))
    expect(within(dialog).getByText('refs/a.md')).toBeTruthy()
  })

  it('opens binary resources with the system program instead of previewing', async () => {
    // 回归：xlsx / pyc 这类资源原本也给了「查看」，点下去只会报
    // SKILL_RESOURCE_INVALID（不是文本文件）。现在改走系统程序。
    const openResource = vi.fn(async () => ({ ok: true, message: '' }))
    installBridge({
      openResource,
      detail: vi.fn(async () => ({
        info: demo,
        content: '---\nname: demo\n---\n# Steps',
        body: '# Steps',
        resources: [
          { path: 'assets/模板.xlsx', size: 2048, binary: true },
          { path: 'scripts/run.py', size: 120, binary: false },
        ],
      })),
    })
    render(<SkillsPanel />)
    const dialog = await openDemoDetail()

    fireEvent.click(await within(dialog).findByRole('button', { name: '资源文件（2）' }))
    expect(within(dialog).getByText('assets/模板.xlsx')).toBeTruthy()
    // 文本资源仍是应用内预览，二进制资源换成系统打开。
    expect(within(dialog).getAllByRole('button', { name: '查看' })).toHaveLength(1)

    fireEvent.click(within(dialog).getByRole('button', { name: '在应用程序中打开' }))
    await waitFor(() => expect(openResource).toHaveBeenCalledWith('demo', 'assets/模板.xlsx'))
  })

  it('tells the user when the system has no program for the file', async () => {
    const openResource = vi.fn(async () => ({ ok: false, message: 'Failed to open path' }))
    installBridge({
      openResource,
      detail: vi.fn(async () => ({
        info: demo,
        content: '---\nname: demo\n---\n# Steps',
        body: '# Steps',
        resources: [{ path: 'assets/blob.bin', size: 8, binary: true }],
      })),
    })
    render(
      <>
        <SkillsPanel />
        <NotificationHost />
      </>,
    )
    const dialog = await openDemoDetail()
    fireEvent.click(await within(dialog).findByRole('button', { name: '资源文件（1）' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '在应用程序中打开' }))

    // 失败不当作异常：明确告诉用户系统里没有能打开它的程序。
    expect(await screen.findByText('没有可用的打开方式')).toBeTruthy()
    expect(screen.getByText('Failed to open path')).toBeTruthy()
  })
})
