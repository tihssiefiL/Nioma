// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ProjectHandoff, ProjectInfo, SessionInfo } from '@nioma/protocol'
import {
  HandoffDialog,
  buildHandoffSummary,
  extractProjectSummary,
  loadHandoffSummary,
  matchesProjectName,
} from './HandoffDialog'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { draftsAtom } from '../atoms/ui-atoms'
import { updateSessionChat } from '../atoms/chat-atoms'

const DEMO: ProjectInfo = {
  id: 'p1',
  name: 'Demo',
  root: '/proj/demo',
  createdAt: 1,
  updatedAt: 1,
}

function generalSession(): SessionInfo {
  return {
    id: 'g1',
    projectId: '',
    mode: 'agent',
    scope: 'general',
    tools: 'auto',
    title: '检查依赖',
    channelId: 'c1',
    modelId: 'm1',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
  }
}

function gitStatus(overrides: { isRepo?: boolean; staged?: number; unstaged?: number; untracked?: number } = {}) {
  return {
    repo: {
      isRepo: overrides.isRepo ?? true,
      branch: 'main',
      detached: false,
      ahead: 0,
      behind: 0,
      hasRemote: true,
    },
    files: [],
    counts: {
      staged: overrides.staged ?? 0,
      unstaged: overrides.unstaged ?? 0,
      untracked: overrides.untracked ?? 0,
      conflicted: 0,
    },
    clean:
      (overrides.staged ?? 0) + (overrides.unstaged ?? 0) + (overrides.untracked ?? 0) === 0,
  }
}

function seed(store: ReturnType<typeof getDefaultStore>) {
  store.set(sessionsAtom, [generalSession()])
  store.set(activeSessionIdAtom, 'g1')
  store.set(modeAtom, 'chat')
  store.set(activeProjectIdAtom, null)
  store.set(projectsAtom, [])
  store.set(draftsAtom, {})
  updateSessionChat('g1', (state) => ({
    ...state,
    messages: [
      { id: 'm1', role: 'user', text: '检查 p1 的依赖是否有风险' },
      { id: 'm2', role: 'assistant', text: '结论：lodash 命中 CVE-2021-23337，建议升级到 4.17.21。' },
    ],
  }))
}

function installBridge(
  overrides: {
    status?: unknown
    worktree?: ReturnType<typeof vi.fn>
    projects?: ProjectInfo[]
    created?: SessionInfo
    /** `session.list()` 里的已有会话；默认只有新建的那条。 */
    existing?: SessionInfo[]
    /** 通用会话工作目录里的报告产物（文件列表 + 按路径的内容）。 */
    workspace?: { files: Array<{ path: string; size: number; modifiedAt: number }>; contents: Record<string, string> }
    /** 主进程记录的结构化项目转交（ProjectHandoff）。 */
    handoffs?: ProjectHandoff[]
  } = {},
) {
  const created: SessionInfo =
    overrides.created ??
    ({
      id: 'p-new',
      projectId: 'p1',
      mode: 'agent',
      scope: 'project',
      title: '新会话',
      channelId: 'c1',
      modelId: 'm1',
      status: 'idle',
      createdAt: 2,
      updatedAt: 2,
    } as SessionInfo)
  const create = vi.fn(async () => created)
  const listSessions = vi.fn(async () => [created, ...(overrides.existing ?? [])])
  const start = vi.fn(async () => ({ runId: 'r1' }))
  const worktree =
    overrides.worktree ??
    vi.fn(async () => ({ ...DEMO, id: 'p-wt', name: 'handoff', root: '/proj/wt' }))
  const projects = overrides.projects ?? [DEMO]
  const workspace = overrides.workspace
  const bridge = {
    projects: { list: vi.fn(async () => projects) },
    handoffs: { list: vi.fn(async () => overrides.handoffs ?? []) },
    session: {
      create,
      list: listSessions,
      listWorkspaceFiles: vi.fn(async () => workspace?.files ?? []),
      readWorkspaceFile: vi.fn(async (_sid: string, path: string) =>
        workspace?.contents[path] ? { path, text: workspace.contents[path]! } : null,
      ),
    },
    agent: { start },
    git: {
      status: vi.fn(async () => overrides.status ?? gitStatus()),
      log: vi.fn(async () => [
        { hash: 'abcdef1234567890', short: 'abcdef1', subject: '初始提交', author: 'a', email: 'a@b', at: 1, refs: [] },
      ]),
      worktree,
    },
  }
  Object.defineProperty(window, 'nioma', { configurable: true, writable: true, value: bridge })
  return { bridge, create, start, worktree }
}

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('buildHandoffSummary', () => {
  it('只取最近一轮任务与结论，并提示由用户发送', () => {
    const text = buildHandoffSummary('检查依赖', [
      { id: 'a', role: 'user', text: '旧问题' },
      { id: 'b', role: 'assistant', text: '旧回答' },
      { id: 'c', role: 'user', text: '检查 p1 的依赖' },
      { id: 'd', role: 'assistant', text: '结论：升级 lodash' },
    ])
    expect(text).toContain('检查 p1 的依赖')
    expect(text).toContain('结论：升级 lodash')
    expect(text).toContain('由你发送')
    expect(text).not.toContain('旧问题')
  })
})

describe('HandoffDialog（B1.2）', () => {
  it('在项目中新建 Agent 会话：明示共享目录，只预填草稿，不自动发送', async () => {
    const store = getDefaultStore()
    seed(store)
    const { create, start } = installBridge({ existing: [generalSession()] })
    render(<HandoffDialog open onClose={() => {}} />)

    await screen.findByText(/\/proj\/demo/)
    expect(screen.getByText(/共享同一份文件/)).toBeTruthy()
    // 等摘要加载完（加载中按钮禁用）。
    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('升级到 4.17.21'))

    fireEvent.click(screen.getByRole('button', { name: '在项目中新建 Agent 会话' }))

    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'agent', scope: 'project', projectId: 'p1' })),
    )
    await waitFor(() => expect(store.get(draftsAtom)['p-new']).toContain('升级到 4.17.21'))
    expect(store.get(draftsAtom)['p-new']).toContain('由你发送')
    // 不自动发送：只写草稿，不起 run。
    expect(start).not.toHaveBeenCalled()
    // 来源会话保留，切到目标项目与会话。
    expect(store.get(sessionsAtom).some((item) => item.id === 'g1')).toBe(true)
    expect(store.get(activeSessionIdAtom)).toBe('p-new')
    expect(store.get(activeProjectIdAtom)).toBe('p1')
    expect(store.get(modeAtom)).toBe('agent')
  })

  it('取消或仅分析都不创建任务', async () => {
    const store = getDefaultStore()
    seed(store)
    const { create } = installBridge()
    const onClose = vi.fn()
    render(<HandoffDialog open onClose={onClose} />)
    await screen.findByText(/\/proj\/demo/)

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '仅分析' }))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(create).not.toHaveBeenCalled()
    expect(store.get(sessionsAtom).map((item) => item.id)).toEqual(['g1'])
  })

  it('有未提交修改时推荐独立工作区，确认后在新工作区预填草稿', async () => {
    const store = getDefaultStore()
    seed(store)
    const createdWt: SessionInfo = {
      id: 'p-wt-session',
      projectId: 'p-wt',
      mode: 'agent',
      scope: 'project',
      title: '新会话',
      channelId: 'c1',
      modelId: 'm1',
      status: 'idle',
      createdAt: 3,
      updatedAt: 3,
    }
    const { bridge, create } = installBridge({
      status: gitStatus({ unstaged: 2 }),
      created: createdWt,
    })
    render(<HandoffDialog open onClose={() => {}} />)

    expect(await screen.findByText(/建议创建独立工作区/)).toBeTruthy()
    expect(screen.getByText(/未暂存 2/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '创建独立工作区' }))
    await waitFor(() => expect(bridge.git.worktree).toHaveBeenCalled())
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ scope: 'project', projectId: 'p-wt' })),
    )
    await waitFor(() => expect(store.get(draftsAtom)['p-wt-session']).toContain('升级到 4.17.21'))
    // 原项目没有被写入：没有为 p1 新建会话。
    expect(create).not.toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' }))
  })

  it('独立工作区创建失败时说明原因，不创建会话也不回退原目录', async () => {
    const store = getDefaultStore()
    seed(store)
    const worktree = vi.fn(async () => {
      throw new Error('请先完成首次提交')
    })
    const { create } = installBridge({ worktree })
    render(<HandoffDialog open onClose={() => {}} />)
    await screen.findByText(/\/proj\/demo/)
    // 等 Git 检测完（按钮在检测完成前是禁用的）
    await screen.findByText('main · 已暂存 0 · 未暂存 0 · 未跟踪 0')

    fireEvent.click(screen.getByRole('button', { name: '创建独立工作区' }))
    expect(await screen.findByText(/请先完成首次提交/)).toBeTruthy()
    expect(screen.getByText(/不会自动回退到原目录写入/)).toBeTruthy()
    expect(create).not.toHaveBeenCalled()
    expect(store.get(sessionsAtom).map((item) => item.id)).toEqual(['g1'])
  })

  it('取消选择存放位置不会创建任何会话', async () => {
    const store = getDefaultStore()
    seed(store)
    const worktree = vi.fn(async () => null)
    const { create } = installBridge({ worktree })
    render(<HandoffDialog open onClose={() => {}} />)
    await screen.findByText(/\/proj\/demo/)
    // 等 Git 检测完：检测完才会启用独立工作区按钮。
    await screen.findByText('main · 已暂存 0 · 未暂存 0 · 未跟踪 0')

    fireEvent.click(screen.getByRole('button', { name: '创建独立工作区' }))
    await waitFor(() => expect(worktree).toHaveBeenCalled())
    expect(create).not.toHaveBeenCalled()
  })

  it('非 Git 项目禁用独立工作区并说明原因', async () => {
    const store = getDefaultStore()
    seed(store)
    installBridge({ status: gitStatus({ isRepo: false }) })
    render(<HandoffDialog open onClose={() => {}} />)

    expect(await screen.findByText('不是 Git 仓库')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: '创建独立工作区' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(screen.getByText(/不是 Git 仓库，无法创建独立工作区/)).toBeTruthy()
  })

  it('运行中任务存在时提示并推荐独立工作区', async () => {
    const store = getDefaultStore()
    seed(store)
    store.set(sessionsAtom, [
      generalSession(),
      {
        ...generalSession(),
        id: 'run-1',
        projectId: 'p1',
        scope: 'project',
        status: 'running',
        title: '正在改',
      },
    ])
    installBridge()
    render(<HandoffDialog open onClose={() => {}} />)

    expect(await screen.findByText('1 个')).toBeTruthy()
    expect(screen.getByText(/有任务在运行/)).toBeTruthy()
  })
})

describe('extractProjectSummary / loadHandoffSummary', () => {
  const report = [
    '# 依赖漏洞排查报告',
    '',
    '## 结论摘要',
    '',
    '| 仓库 | 结论 | 命中的包 |',
    '| --- | --- | --- |',
    '| Demo | 命中 | lodash 4.17.20 |',
    '| Backend | 未命中 | — |',
    '',
    '## 逐仓库证据',
    '',
    '### Demo：命中',
    '',
    '- 建议升级路径：把 lodash 升级到 4.17.21',
    '',
    '### Backend：未命中',
    '',
    '- 实际版本 4.17.25，未命中',
  ].join('\n')

  it('只提取目标项目的摘要行与证据 section，不带其他项目', () => {
    const extracted = extractProjectSummary(report, 'Demo')
    expect(extracted).toContain('| Demo | 命中 |')
    expect(extracted).toContain('### Demo：命中')
    expect(extracted).toContain('升级到 4.17.21')
    expect(extracted).not.toContain('Backend')
    expect(extractProjectSummary(report, 'NotExists')).toBeNull()
  })

  it('有报告时优先用报告，只带目标项目相关内容', async () => {
    const store = getDefaultStore()
    seed(store)
    installBridge({
      workspace: {
        files: [{ path: 'reports/dependency-report.md', size: 100, modifiedAt: 10 }],
        contents: { 'reports/dependency-report.md': report },
      },
    })
    const summary = await loadHandoffSummary({
      sourceId: 'g1',
      sourceTitle: '检查依赖',
      projectName: 'Demo',
      projectRoot: '/proj/demo',
    })
    expect(summary.kind).toBe('legacy-report')
    expect(summary.requiresConfirm).toBe(true)
    expect(summary.source).toBe('reports/dependency-report.md')
    expect(summary.text).toContain('### Demo：命中')
    expect(summary.text).not.toContain('Backend')
  })

  it('没有可用报告时回退到最近一轮对话', async () => {
    const store = getDefaultStore()
    seed(store)
    installBridge({ workspace: { files: [], contents: {} } })
    const summary = await loadHandoffSummary({
      sourceId: 'g1',
      sourceTitle: '检查依赖',
      projectName: 'Demo',
    })
    expect(summary.kind).toBe('conversation')
    expect(summary.text).toContain('升级到 4.17.21')
  })
})

describe('HandoffDialog 转交内容预览与编辑', () => {
  const report = [
    '# 依赖漏洞排查报告',
    '',
    '## 逐仓库证据',
    '',
    '### Demo：命中',
    '',
    '- 建议升级路径：把 lodash 升级到 4.17.21',
    '',
    '### Backend：未命中',
    '',
    '- 实际版本 4.17.25',
  ].join('\n')

  it('展示可编辑的转交内容；有报告时只含本项目条目，编辑后按编辑后的内容预填', async () => {
    const store = getDefaultStore()
    seed(store)
    const { create } = installBridge({
      workspace: {
        files: [{ path: 'reports/dependency-report.md', size: 100, modifiedAt: 10 }],
        contents: { 'reports/dependency-report.md': report },
      },
    })
    render(<HandoffDialog open onClose={() => {}} />)

    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('### Demo：命中'))
    expect(area.value).not.toContain('Backend')
    expect((await screen.findByRole('status')).textContent).toMatch(/按项目名称匹配/)

    fireEvent.change(area, { target: { value: '我改过的转交内容：只修 Demo 的 lodash' } })
    fireEvent.click(screen.getByRole('button', { name: '在项目中新建 Agent 会话' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    await waitFor(() => expect(store.get(draftsAtom)['p-new']).toBe('我改过的转交内容：只修 Demo 的 lodash'))
  })

  it('没有报告时提示可能包含其他项目内容', async () => {
    const store = getDefaultStore()
    seed(store)
    installBridge({ workspace: { files: [], contents: {} } })
    render(<HandoffDialog open onClose={() => {}} />)

    expect(await screen.findByText(/可能含其他项目的内容/)).toBeTruthy()
    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('升级到 4.17.21'))
  })
})

describe('转交摘要边界（复审修正）', () => {
  const twoProjects: ProjectInfo[] = [
    DEMO,
    {
      id: 'p2',
      name: 'Nioma-Remote',
      root: '/proj/nioma-remote',
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  it('项目名相同前缀不误匹配：选择 Nioma 不会提取 Nioma-Remote 的条目', () => {
    const report = [
      '| Nioma | A |',
      '| Nioma-Remote | B |',
      '',
      '### Nioma',
      'A',
      '',
      '### Nioma-Remote',
      'B',
    ].join('\n')
    const extracted = extractProjectSummary(report, 'Nioma')
    expect(extracted).toContain('| Nioma | A |')
    expect(extracted).toContain('### Nioma')
    expect(extracted).not.toContain('Nioma-Remote')
    expect(matchesProjectName('Nioma：命中', 'Nioma')).toBe(true)
    expect(matchesProjectName('Nioma-Remote', 'Nioma')).toBe(false)
    expect(matchesProjectName('**Nioma**', 'Nioma')).toBe(true)
  })

  it('摘要加载中禁用转交按钮', async () => {
    const store = getDefaultStore()
    seed(store)
    let resolveFiles!: (files: Array<{ path: string; size: number; modifiedAt: number }>) => void
    const pending = new Promise<Array<{ path: string; size: number; modifiedAt: number }>>((resolve) => {
      resolveFiles = resolve
    })
    const { bridge } = installBridge({ projects: [DEMO] })
    bridge.session.listWorkspaceFiles.mockImplementation(() => pending)
    render(<HandoffDialog open onClose={() => {}} />)

    const button = (await screen.findByRole('button', { name: '在项目中新建 Agent 会话' })) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(true))
    resolveFiles([])
    await waitFor(() => expect(button.disabled).toBe(false))
  })

  it('用户清空摘要后提交保持为空，不自动回填对话摘要', async () => {
    const store = getDefaultStore()
    seed(store)
    const { create } = installBridge({ workspace: { files: [], contents: {} } })
    render(<HandoffDialog open onClose={() => {}} />)

    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('升级到 4.17.21'))
    fireEvent.change(area, { target: { value: '' } })
    const button = screen.getByRole('button', { name: '在项目中新建 Agent 会话' }) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    expect(area.value).toBe('')
    fireEvent.click(button)

    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(store.get(draftsAtom)['p-new']).toBe('')
  })

  it('切换目标项目后旧项目摘要不再残留（有其他项目内容时也不带过来）', async () => {
    const store = getDefaultStore()
    seed(store)
    const report = ['## 逐仓库证据', '', '### Demo：命中', '', '- 升级到 4.17.21', '', '### Nioma-Remote：未命中', '', '- 无需处理'].join('\n')
    installBridge({
      projects: twoProjects,
      workspace: {
        files: [{ path: 'reports/dependency-report.md', size: 100, modifiedAt: 10 }],
        contents: { 'reports/dependency-report.md': report },
      },
    })
    render(<HandoffDialog open onClose={() => {}} />)

    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('### Demo：命中'))

    // 切到 Nioma-Remote：报告里有它的 section，摘要只含它的内容。
    fireEvent.click(screen.getByRole('combobox', { name: '目标项目' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Nioma-Remote' }))
    await waitFor(() => expect(area.value).toContain('### Nioma-Remote：未命中'))
    expect(area.value).not.toContain('### Demo：命中')
  })
})

describe('转交摘要的项目标识匹配优先级', () => {
  it('优先按项目 ID 匹配，且不做子串命中', () => {
    const report = '### p1：命中\n\n- lodash 4.17.20 命中 CVE\n\n### p10：未命中\n'
    const extracted = extractProjectSummary(report, { id: 'p1', name: 'Demo', root: '/proj/demo' })
    expect(extracted).toContain('p1：命中')
    expect(extracted).not.toContain('p10')
    expect(extractProjectSummary('### p10\n\n- x', { id: 'p1' })).toBeNull()
  })

  it('其次按真实路径匹配，路径前缀不误匹配同名前缀目录', () => {
    const byPath = extractProjectSummary('### /proj/nioma-remote：未命中\n\n- 无风险\n', {
      id: 'p2',
      name: 'Nioma-Remote',
      root: '/proj/nioma-remote',
    })
    expect(byPath).toContain('/proj/nioma-remote')
    expect(
      extractProjectSummary('### /proj/nioma-remote-2：未命中\n\n- 无风险\n', {
        id: 'p2',
        name: 'Nioma-Remote',
        root: '/proj/nioma-remote',
      }),
    ).toBeNull()
  })

  it('没有 ID / 路径时回退到完整项目名或目录名', () => {
    const report = '### Demo：命中\n\n- 升级到 4.17.21\n'
    expect(extractProjectSummary(report, { id: 'p1', name: 'Demo' })).toContain('### Demo：命中')
    const byDirName = '### demo：命中\n\n- 升级到 4.17.21\n'
    expect(extractProjectSummary(byDirName, { id: 'p1', name: 'Demo', root: '/proj/demo' })).toContain('### demo：命中')
  })
})

describe('ProjectHandoff 结构化转交（ID 优先）', () => {
  const handoff: ProjectHandoff = {
    projectId: 'p1',
    projectRoot: '/proj/demo',
    projectName: 'Demo',
    title: '依赖漏洞排查：命中 lodash',
    summary: 'lodash 4.17.20 命中 CVE，建议升级到 4.17.21。',
    evidence: ['package-lock.json：lodash 4.17.20（间接，express → lodash）'],
    suggestions: ['升级 lodash 到 4.17.21 后重新扫描'],
    sourceSessionId: 'g1',
    source: 'dependency-vulnerability-review',
    createdAt: 10,
  }

  it('按项目 ID 精确匹配结构化记录，直接生成带证据与建议的转交内容', async () => {
    const store = getDefaultStore()
    seed(store)
    installBridge({ handoffs: [handoff] })
    render(<HandoffDialog open onClose={() => {}} />)

    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('依赖漏洞排查：命中 lodash'))
    expect(area.value).toContain('项目 ID p1')
    expect(area.value).toContain('lodash 4.17.20（间接，express → lodash）')
    expect(area.value).toContain('升级 lodash 到 4.17.21 后重新扫描')
    expect(await screen.findByText(/已按项目 ID 匹配到结构化转交记录/)).toBeTruthy()
  })

  it('结构化记录里没有目标项目的 ID 时，不降级按名称去解析旧报告', async () => {
    const store = getDefaultStore()
    seed(store)
    const other: ProjectInfo = { id: 'p2', name: 'Nioma-Remote', root: '/proj/nioma-remote', createdAt: 1, updatedAt: 1 }
    const legacyReport = ['## 逐仓库证据', '', '### Demo：命中', '', '- 旧报告的 Demo 条目'].join('\n')
    installBridge({
      projects: [DEMO, other],
      handoffs: [handoff],
      workspace: {
        files: [{ path: 'reports/dependency-report.md', size: 10, modifiedAt: 1 }],
        contents: { 'reports/dependency-report.md': legacyReport },
      },
    })
    render(<HandoffDialog open onClose={() => {}} />)

    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('依赖漏洞排查：命中 lodash'))

    // 切到另一个项目（没有它的结构化记录）：不按名称回退，提示并给对话摘要。
    fireEvent.click(screen.getByRole('combobox', { name: '目标项目' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Nioma-Remote' }))
    expect(await screen.findByText(/结构化转交记录里没有这个项目/)).toBeTruthy()
    expect(area.value).not.toContain('旧报告的 Demo 条目')
  })

  it('没有项目 ID 的结构化记录按规范化真实路径匹配（未登记目录）', async () => {
    const store = getDefaultStore()
    seed(store)
    installBridge({
      handoffs: [{ ...handoff, projectId: undefined, projectRoot: '/proj/demo/' }],
    })
    render(<HandoffDialog open onClose={() => {}} />)

    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).toContain('依赖漏洞排查：命中 lodash'))
    expect(area.value).toContain('未登记目录')
  })

  it('有 ID 的结构化记录项目中，目标项目按真实路径也不误配（ID 对不上就不匹配）', async () => {
    const store = getDefaultStore()
    seed(store)
    // 记录带 ID p1 但根路径与目标 Demo 相同（模拟脏数据）：ID 优先，目标 p2 不能拿它。
    const other: ProjectInfo = { id: 'p2', name: 'Other', root: '/proj/demo', createdAt: 1, updatedAt: 1 }
    installBridge({ projects: [other], handoffs: [handoff] })
    render(<HandoffDialog open onClose={() => {}} />)

    const area = (await screen.findByRole('textbox', { name: '转交内容' })) as HTMLTextAreaElement
    await waitFor(() => expect(area.value).not.toContain('依赖漏洞排查：命中 lodash'))
    expect(await screen.findByText(/结构化转交记录里没有这个项目/)).toBeTruthy()
  })
})
