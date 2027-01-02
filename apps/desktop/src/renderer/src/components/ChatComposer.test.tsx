// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ChannelPublic, ProjectInfo, SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { activePreviewIdAtom } from '../atoms/preview-atoms'
import { sidePanelTabAtom, draftsAtom, inlineFilesAtom, sidePanelCollapsedAtom } from '../atoms/ui-atoms'
import { folderTargetAtom } from '../lib/folder-reveal'
import { AttachmentChip } from './AttachmentChip'
import { FilesTab } from './FilesTab'
import { sessionChatsAtom } from '../atoms/chat-atoms'
import { quoteDraftsStoreAtom } from '../atoms/quote-drafts'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { turnQueuesAtom } from '../atoms/turn-queues'
import { createSessionChat } from '../lib/chat-reducer'
import * as navigation from './MessageNav'
import * as toolbar from './ComposerToolbar'
import * as composerFiles from '../lib/composer-files'
import { ChatView } from './ChatView'
import { notificationsAtom } from '../ui'

/**
 * 输入区的交互基线。
 *
 * 这是 ChatView 状态最密集的一块（草稿、附件、引用、模型/MCP 选择、发送与停止）。
 * 在动它的状态结构之前，先把「没渠道会提示」「输入后会发送」这两条骨架行为钉住。
 */

const session: SessionInfo = {
  id: 's1',
  projectId: 'p1',
  mode: 'agent',
  title: '会话',
  channelId: 'ch-1',
  modelId: 'gpt-x',
  status: 'idle',
  createdAt: 1,
  updatedAt: 1,
}

const second: SessionInfo = {
  ...session,
  id: 's2',
  title: '另一个会话',
}

function channel(): ChannelPublic {
  return {
    id: 'ch-1',
    provider: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.example.com',
    models: ['gpt-x'],
    hasApiKey: true,
    createdAt: 1,
    updatedAt: 1,
  }
}

function installBridge(options: { channels: ChannelPublic[] } = { channels: [channel()] }) {
  const send = vi.fn(async () => ({ runId: 'r1' }))
  const stop = vi.fn(async () => undefined)
  const setTools = vi.fn(
    async (sessionId: string, tools: 'auto' | 'off'): Promise<SessionInfo> => ({
      ...session,
      id: sessionId,
      tools,
    }),
  )
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      channels: { list: vi.fn(async () => options.channels) },
      session: {
        list: vi.fn(async () => [session, second]),
        history: vi.fn(async () => []),
        setChannel: vi.fn(async () => session),
        setMcp: vi.fn(async () => session),
        setSkillPins: vi.fn(async () => session),
        setTools,
        revert: vi.fn(async () => ({ turnId: 't1', changes: [] })),
        fork: vi.fn(async () => session),
        rewind: vi.fn(async () => ({ turns: [], dropped: 0 })),
        thinking: vi.fn(async () => null),
        export: vi.fn(async () => ({ saved: false })),
        search: vi.fn(async () => ({ hits: [], scanned: 0, skipped: 0, truncated: false })),
        tasks: {
          list: vi.fn(async () => []),
          onProgress: vi.fn(() => () => undefined),
        },
        todos: {
          list: vi.fn(async () => []),
          add: vi.fn(async () => ({})),
          toggle: vi.fn(async () => ({})),
          remove: vi.fn(async () => undefined),
          onChanged: vi.fn(() => () => undefined),
        },
      },
      agent: {
        send,
        stop,
        run: vi.fn(async () => ({ runId: 'r1' })),
        pending: vi.fn(async () => []),
        poll: vi.fn(async () => []),
        context: vi.fn(async () => ({})),
        // 头部授权入口会按会话拉一次列表；测试里没有授权。
        grants: vi.fn(async () => []),
        revokeGrant: vi.fn(async () => true),
      },
      mcp: { list: vi.fn(async () => ({ servers: [], sessionChoices: [] })) },
      skills: { list: vi.fn(async () => []) },
      files: {
        getPathForFile: vi.fn((file: File) => '/tmp/project/' + file.name),
        // @ 引用需要项目文件树；不绑定项目时 picker 不会打开。
        tree: vi.fn(async () => [
          { name: 'main.ts', path: 'src/main.ts', type: 'file' },
          { name: 'asset.png', path: 'asset.png', type: 'file' },
          { name: '.husky', path: '.husky', type: 'dir', children: [
            { name: 'pre-commit', path: '.husky/pre-commit', type: 'file' },
          ] },
        ]),
        onChanged: vi.fn(() => () => undefined),
      },
      attachments: {
        preview: vi.fn(async () => ({})),
        createImage: vi.fn(async (_sessionId: string, _data: string, name?: string, mimeType?: string) => ({
          id: 'img0',
          name: name || 'pasted-image.png',
          mimeType: mimeType || 'image/png',
          size: 68,
          kind: 'image',
          source: 'paste',
          createdAt: 1,
        })),
        createClipboardImage: vi.fn(async () => null),
        createClipboardFiles: vi.fn(async () => []),
        createText: vi.fn(async () => ({
          id: 't0',
          name: 'pasted-text.md',
          mimeType: 'text/markdown',
          size: 4001,
          kind: 'file',
          source: 'paste',
          createdAt: 1,
        })),
        // 改动文件点击开预览需要生成目录根；测试里给一个固定路径即可。
        generatedRoot: vi.fn(async () => '/tmp/generated'),
        generatedTree: vi.fn(async () => []),
        list: vi.fn(async () => []),
        onChanged: vi.fn(() => () => undefined),
        pick: vi.fn(async () => [
          {
            id: 'a1',
            name: 'note.md',
            mimeType: 'text/markdown',
            size: 12,
            kind: 'file',
            source: 'upload',
            createdAt: 1,
          },
        ]),
      },
      references: {
        addPaths: vi.fn(async () => []),
        list: vi.fn(async () => []),
        onChanged: vi.fn(() => () => undefined),
      },
      library: {
        list: vi.fn(async (input: { kind?: string; scope: string }) =>
          input.kind === 'template' && input.scope === 'project'
            ? [
                {
                  id: 'tpl-project',
                  kind: 'template',
                  scope: 'project',
                  projectId: 'p1',
                  title: '项目修复流程',
                  excerpt: '看日志再改代码',
                  pinned: false,
                  rank: 0,
                  revision: 1,
                  createdAt: 1,
                  updatedAt: 2,
                  attachmentCount: 0,
                  refCount: 0,
                },
              ]
            : [
                {
                  id: 'tpl-global',
                  kind: 'template',
                  scope: 'global',
                  title: '全局周报',
                  excerpt: '整理本周提交',
                  pinned: true,
                  rank: 0,
                  revision: 1,
                  createdAt: 1,
                  updatedAt: 1,
                  attachmentCount: 0,
                  refCount: 0,
                },
              ],
        ),
        get: vi.fn(),
        save: vi.fn(async () => ({ id: 'saved' })),
        remove: vi.fn(async () => undefined),
        restore: vi.fn(),
        setPinned: vi.fn(async () => undefined),
        setDone: vi.fn(),
        reorder: vi.fn(),
        previewAsset: vi.fn(),
        materialize: vi.fn(async (input: { id: string }) => ({
          text: input.id === 'tpl-global' ? '整理本周提交' : '看日志再改代码',
          refs: [],
          issues: [],
        })),
        startRun: vi.fn(),
        finishRun: vi.fn(),
        onChanged: vi.fn(() => () => undefined),
      },
      diagnostics: { get: vi.fn(async () => null) },
      memory: { list: vi.fn(async () => []) },
      schedule: { onChanged: vi.fn(() => () => undefined) },
    },
  })
  return { send, stop, setTools }
}

beforeEach(() => {
  // jsdom 未实现 scrollIntoView；引用列表用它保持选中项可见。这是环境缺口，
  // 不是产品行为，补个空实现即可。
  Element.prototype.scrollIntoView = () => undefined
  const store = getDefaultStore()
  // jotai 的默认 store 在同一文件内跨用例共享：不清空会话缓存，上一轮用例
  // 发送后留下的 streaming 状态会串到下一条用例里。
  store.set(sessionChatsAtom, new Map())
  store.set(sessionsAtom, [session])
  store.set(activeSessionIdAtom, 's1')
  store.set(projectsAtom, [])
  store.set(activeProjectIdAtom, null)
  store.set(modeAtom, 'agent')
  store.set(quoteDraftsStoreAtom, {})
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('ChatView composer', () => {
  it('skips history work during composition and typing but renders new messages', async () => {
    installBridge()
    const store = getDefaultStore()
    const chat = createSessionChat()
    chat.loaded = true
    chat.messages = Array.from({ length: 100 }, (_, i) => ({
      id: `history-${i}`, role: 'user', text: `历史问题 ${i}`,
    }))
    store.set(sessionChatsAtom, new Map([['s1', chat]]))
    const nav = vi.spyOn(navigation, 'MessageNav')
    const controls = vi.spyOn(toolbar, 'ComposerToolbar')
    const parse = vi.spyOn(composerFiles, 'messageFiles')
    try {
      const { container } = render(<ChatView />)
      await screen.findByText('历史问题 99')
      expect(nav).toHaveBeenCalled()
      expect(controls).toHaveBeenCalled()
      nav.mockClear()
      controls.mockClear()
      expect(parse).toHaveBeenCalled()
      parse.mockClear()
      const input = container.querySelector('textarea')!
      fireEvent.compositionStart(input)
      for (const value of ['n', 'ni', '你']) fireEvent.change(input, { target: { value } })
      expect(input.value).toBe('你')
      expect(store.get(draftsAtom).s1 ?? '').toBe('')
      expect(controls).not.toHaveBeenCalled()
      fireEvent.compositionEnd(input)
      expect(store.get(draftsAtom).s1).toBe('你')
      fireEvent.compositionStart(input)
      fireEvent.change(input, { target: { value: '你hao' } })
      fireEvent.change(input, { target: { value: '你' } })
      fireEvent.compositionEnd(input)
      expect(store.get(draftsAtom).s1).toBe('你')
      fireEvent.change(input, { target: { value: '你好' } })
      expect(store.get(draftsAtom).s1).toBe('你好')
      expect(parse).not.toHaveBeenCalled()
      expect(nav).not.toHaveBeenCalled()
      // 从空白变成可发送时，工具栏更新一次。
      expect(controls).toHaveBeenCalledTimes(1)
      act(() => {
        store.set(sessionChatsAtom, new Map([['s1', {
          ...chat, messages: [...chat.messages, { id: 'u2', role: 'user' as const, text: '新问题' }],
        }]]))
      })
      expect(screen.getByText('新问题')).toBeTruthy()
      fireEvent.change(input, { target: { value: '' } })
    } finally {
      parse.mockRestore()
      nav.mockRestore()
      controls.mockRestore()
    }
  })

  it('tells the user to configure a channel when the session has none', async () => {
    installBridge({ channels: [] })
    // 没有绑定渠道的会话，才会落到「请先添加渠道」这条提示；
    // 绑过又被删的会话提示的是另一句（见下一条）。
    getDefaultStore().set(sessionsAtom, [{ ...session, channelId: '' }])
    render(<ChatView />)

    expect(await screen.findByText(/请先在「设置 → 模型渠道」添加渠道/)).toBeTruthy()
  })

  it('says the bound channel is gone when the session points at a missing one', async () => {
    installBridge({ channels: [] })
    render(<ChatView />)

    expect(await screen.findByText(/当前会话绑定的渠道已被删除/)).toBeTruthy()
  })

  it('places project checks after the expert picker and updates the command count', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(projectsAtom, [{ id: 'p1', name: 'Demo', root: '/tmp/demo', createdAt: 1, updatedAt: 1 }])
    store.set(activeProjectIdAtom, 'p1')
    render(<ChatView />)
    const checks = await screen.findByRole('button', { name: /自动验收/ })
    const expert = screen.getByRole('button', { name: /^顾问/ })
    expect(checks.closest('.composer-extensions')).toBeTruthy()
    expect(
      expert.compareDocumentPosition(checks) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    fireEvent.click(checks)
    fireEvent.change(screen.getByLabelText('验收命令'), { target: { value: 'bun run test' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    fireEvent.click(await screen.findByRole('button', { name: '自动验收 · 1 条命令' }))
    fireEvent.change(screen.getByLabelText('验收命令'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('button', { name: '自动验收 · 关' })).toBeTruthy()
  })

  it('sends the latest draft even when the toolbar stays enabled', async () => {
    const { send } = installBridge()
    render(<ChatView />)

    const input = await screen.findByPlaceholderText(/输入任务/)
    fireEvent.change(input, { target: { value: '帮我' } })

    const button = await screen.findByLabelText('发送')
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    fireEvent.change(input, { target: { value: '帮我修一下启动' } })
    fireEvent.click(button)

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith('帮我修一下启动', 's1', [], []),
    )
  })

  it('keeps send disabled until something is typed', async () => {
    installBridge()
    const { container } = render(<ChatView />)

    const input = await screen.findByPlaceholderText(/输入任务/)
    // 渠道是异步加载的：发送按钮在渠道就位后才出现，先等它。
    const button = (await waitFor(() => {
      const found = container.querySelector('.composer-send')
      expect(found).not.toBeNull()
      return found as HTMLButtonElement
    }))
    expect(button.disabled).toBe(true)

    fireEvent.change(input, { target: { value: 'x' } })
    await waitFor(() => expect(button.disabled).toBe(false))
  })
})

describe('ChatView composer failure and run states', () => {
  it('surfaces a send failure and restores the unsent text into the composer', async () => {
    const { send } = installBridge()
    send.mockRejectedValueOnce(new Error('网关 502'))
    render(<ChatView />)

    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '发不出去的任务' } })
    fireEvent.click(await screen.findByLabelText('发送'))

    // 失败原因必须留在对话区，而不是静默消失。
    expect(await screen.findByText('网关 502')).toBeTruthy()
    // 发送被拒时正文要回到输入框，不能把用户写的内容弄丢。
    await waitFor(() => expect(input.value).toBe('发不出去的任务'))
  })

  it('swaps send for stop while running, and refuses a second send', async () => {
    const { send, stop } = installBridge()
    render(<ChatView />)

    const input = await screen.findByPlaceholderText(/输入任务/)
    fireEvent.change(input, { target: { value: '长任务' } })
    fireEvent.click(await screen.findByLabelText('发送'))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))

    // 运行中：停止按钮出现，发送按钮消失。
    const stopButton = await screen.findByLabelText('停止')
    expect(screen.queryByLabelText('发送')).toBeNull()

    const card = stopButton.closest('.composer-card')!
    expect(card.querySelector('.composer-toolbar .composer-status')).toBeTruthy()
    expect(card.nextElementSibling?.querySelector('.mcp-picker')).toBeTruthy()
    expect(stopButton.closest('.composer-meta')?.textContent).toContain('排队发送')
    fireEvent.click(stopButton)
    await waitFor(() => expect(stop).toHaveBeenCalled())
  })

  it('steers a queued message without consuming the draft and shows the confirmed user bubble', async () => {
    installBridge()
    const steer = vi.fn(async () => undefined)
    const queueRemove = vi.fn()
    Object.assign(window.nioma.agent, { steer, queueRemove })
    const store = getDefaultStore()
    render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '长任务' } })
    fireEvent.click(await screen.findByLabelText('发送'))
    await screen.findByLabelText('停止')
    fireEvent.change(input, { target: { value: '保留草稿' } })
    act(() => {
      store.set(turnQueuesAtom, () => ({
        [session.id]: { items: [{ id: 'q1', text: '补充要求' }], paused: true },
      }))
    })
    try {
      fireEvent.click(await screen.findByRole('button', { name: '直接发送' }))
      await waitFor(() => expect(queueRemove).toHaveBeenCalledWith({ sessionId: session.id, queueId: 'q1' }))
      expect(steer).toHaveBeenCalledWith(session.id, 'r1', '补充要求')
      expect(input.value).toBe('保留草稿')
      act(() => {
        const chats = new Map(store.get(sessionChatsAtom))
        chats.set(session.id, { ...chats.get(session.id)!, toolSteps: [
          { id: 'step', name: '追加指令', status: 'ok', input: { text: '补充要求' } },
        ] })
        store.set(sessionChatsAtom, chats)
      })
      const bubble = await screen.findByText('补充要求', { selector: '.message.user .message-text' })
      expect(bubble.closest('.steer-message')?.previousElementSibling?.classList.contains('message-body')).toBe(true)
    } finally {
      act(() => {
        store.set(turnQueuesAtom, () => ({}))
        store.set(draftsAtom, {})
      })
    }
  })

  it('recalls a queued message back into the composer input', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(turnQueuesAtom, () => ({
      [session.id]: { items: [{ id: 'q1', text: '撤回这条' }], paused: true },
    }))
    const queueRemove = vi.fn(async () => ({ sessionId: session.id, items: [], paused: true, sending: false }))
    ;(window as unknown as { nioma: { agent: Record<string, unknown> } }).nioma.agent.queueRemove = queueRemove
    try {
      const { container } = render(<ChatView />)
      await screen.findByPlaceholderText(/输入任务/)
      fireEvent.click(await screen.findByRole('button', { name: '撤回' }))
      const input = container.querySelector('textarea') as HTMLTextAreaElement
      expect(input.value).toBe('撤回这条')
      expect(queueRemove).toHaveBeenCalledWith({ sessionId: session.id, queueId: 'q1' })
    } finally {
      store.set(turnQueuesAtom, () => ({}))
      store.set(draftsAtom, {})
    }
  })

  it('does not send an empty input', async () => {
    const { send } = installBridge()
    const { container } = render(<ChatView />)

    await screen.findByPlaceholderText(/输入任务/)
    const button = (await waitFor(() => {
      const found = container.querySelector('.composer-send')
      expect(found).not.toBeNull()
      return found as HTMLButtonElement
    }))
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('ChatView composer tool pickers', () => {
  it('shows the MCP picker in agent mode', async () => {
    installBridge()
    const { container } = render(<ChatView />)

    await screen.findByPlaceholderText(/输入任务/)
    await waitFor(() => expect(container.querySelector('.mcp-picker')).not.toBeNull())
  })

  it('hides the MCP and skill pickers in chat mode', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(modeAtom, 'chat')
    store.set(sessionsAtom, [{ ...session, mode: 'chat' }])
    const { container } = render(<ChatView />)

    await screen.findByPlaceholderText(/输入任务/)
    // Chat 无工具：MCP 与技能指定器都不渲染，而不是渲染成禁用态。
    expect(container.querySelector('.mcp-picker')).toBeNull()
    expect(container.querySelector('.skill-picker')).toBeNull()
  })
})

describe('ChatView 通用会话工具开关', () => {
  const general: SessionInfo = {
    id: 'g1',
    projectId: '',
    mode: 'agent',
    scope: 'general',
    tools: 'auto',
    title: '通用助手',
    channelId: 'ch-1',
    modelId: 'gpt-x',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
  }

  function renderGeneral(overrides: Partial<SessionInfo> = {}) {
    const bridge = installBridge()
    const store = getDefaultStore()
    store.set(draftsAtom, {})
    store.set(inlineFilesAtom, {})
    const target: SessionInfo = { ...general, ...overrides }
    store.set(sessionsAtom, [target])
    store.set(activeSessionIdAtom, target.id)
    // general 会话在 Chat 标签下展示。
    store.set(modeAtom, 'chat')
    store.set(projectsAtom, [])
    store.set(activeProjectIdAtom, null)
    bridge.setTools.mockImplementation(async (sessionId, tools) => ({ ...target, id: sessionId, tools }))
    render(<ChatView />)
    return { store, setTools: bridge.setTools }
  }

  it.each(['auto', 'off'] as const)('handles mixed Chat drops with tools %s', async tools => {
    renderGeneral({ tools })
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    window.nioma.attachments.createFile = vi.fn(async () => ({
      id: 'a2', name: 'note.txt', mimeType: 'text/plain', size: 2,
      kind: 'file' as const, source: 'upload' as const, createdAt: 1,
    }))
    const files = [new File([], 'docs'), new File(['hi'], 'note.txt')]
    const items = files.map((_, i) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: i === 0 }) }))
    fireEvent.drop(input, { dataTransfer: { types: ['Files'], files, items } })
    await waitFor(() => expect(input.value).toContain('@「note.txt」'))
    if (tools === 'auto') {
      expect(window.nioma.references.addPaths).toHaveBeenCalledWith('g1', ['/tmp/project/docs'])
      expect(input.value).toContain('@「docs」')
      fireEvent.click(screen.getByLabelText('发送'))
      await waitFor(() => expect(window.nioma.agent.send).toHaveBeenCalledWith(
        expect.stringContaining('@"/tmp/project/docs"'), 'g1', [], ['a2'],
      ))
    } else {
      expect(window.nioma.references.addPaths).not.toHaveBeenCalled()
      expect(input.value).not.toContain('docs')
    }
  })

  it('accepts a folder from the current Chat session file panel', async () => {
    renderGeneral()
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    const { panelDrag, PANEL_TYPE } = await import('../lib/composer-files')
    const drag = panelDrag({ kind: 'reference', sessionId: 'g1', path: '/tmp/docs', isDir: true })
    drag.onDragStart({ dataTransfer: { setData: vi.fn() } } as unknown as React.DragEvent)
    fireEvent.drop(input, { dataTransfer: { types: [PANEL_TYPE] } })
    await waitFor(() => expect(input.value).toContain('@「docs」'))
    expect(window.nioma.references.addPaths).not.toHaveBeenCalled()
  })

  it('turns tools off, calls setTools and updates the session in the list', async () => {
    const { store, setTools } = renderGeneral()

    const toggle = await screen.findByRole('switch', { name: '工具' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)

    await waitFor(() => expect(setTools).toHaveBeenCalledWith('g1', 'off'))
    await waitFor(() =>
      expect(store.get(sessionsAtom).find((item) => item.id === 'g1')?.tools).toBe('off'),
    )
    await waitFor(() =>
      expect(toggle.getAttribute('aria-checked')).toBe('false'),
    )
    // 关闭后提示仍是同一会话：可在原会话重新开启。
    expect(await screen.findByText(/工具已关闭 · 纯对话/)).toBeTruthy()
    fireEvent.click(toggle)
    await waitFor(() => expect(setTools).toHaveBeenLastCalledWith('g1', 'auto'))
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
    expect(screen.queryByText(/工具已关闭 · 纯对话/)).toBeNull()
  })

  it('disables the switch while the general session is running', async () => {
    const { setTools } = renderGeneral({ status: 'running' })

    const toggle = await screen.findByRole('switch', { name: '工具' })
    expect(toggle.hasAttribute('disabled')).toBe(true)
    fireEvent.click(toggle)
    expect(setTools).not.toHaveBeenCalled()
  })

  it('disables the switch while the session has queued turns', async () => {
    const { store, setTools } = renderGeneral()
    act(() => {
      store.set(turnQueuesAtom, (previous) => ({
        ...previous,
        g1: { items: [{ id: 'q1', text: '再问一句' }], paused: false },
      }))
    })

    const toggle = await screen.findByRole('switch', { name: '工具' })
    expect(toggle.hasAttribute('disabled')).toBe(true)
    fireEvent.click(toggle)
    expect(setTools).not.toHaveBeenCalled()
  })

  it('does not show the switch for project sessions', async () => {
    installBridge()
    render(<ChatView />)

    await screen.findByPlaceholderText(/输入任务/)
    expect(screen.queryByRole('switch', { name: '工具' })).toBeNull()
  })

  it('hides project-only entries for a general session even when a project is active', async () => {
    installBridge()
    const store = getDefaultStore()
    const project: ProjectInfo = {
      id: 'p1',
      name: 'Demo',
      root: '/tmp/demo',
      createdAt: 1,
      updatedAt: 1,
    }
    store.set(sessionsAtom, [general])
    store.set(activeSessionIdAtom, 'g1')
    store.set(modeAtom, 'chat')
    store.set(projectsAtom, [project])
    store.set(activeProjectIdAtom, 'p1')
    render(<ChatView />)

    expect(await screen.findByRole('switch', { name: '工具' })).toBeTruthy()
    // 自动验收与「存为插件」都依赖当前项目，通用会话不展示。
    expect(screen.queryByRole('button', { name: /自动验收/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /存为插件/ })).toBeNull()
  })
})

describe('ChatView @ mentions', () => {
  it('opens the picker on @ and lists project files', async () => {
    installBridge()
    // @ 引用只在绑定了项目的 Agent 会话里可用。
    const store = getDefaultStore()
    store.set(projectsAtom, [
      { id: 'p1', name: 'Demo', root: '/tmp/demo', createdAt: 1, updatedAt: 1 },
    ])
    store.set(activeProjectIdAtom, 'p1')
    render(<ChatView />)

    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '@' } })

    // picker 出现且列出项目文件。
    expect(await screen.findByLabelText('引用文件')).toBeTruthy()
    expect(await screen.findByText('main.ts')).toBeTruthy()

    // 关闭按钮能收起 picker（插入本身依赖真实光标位置，这里不硬测）。
    fireEvent.click(screen.getByLabelText('关闭引用列表'))
    await waitFor(() => expect(screen.queryByLabelText('引用文件')).toBeNull())
  })
})

describe('ChatView drafts', () => {
  it('keeps a draft per session instead of carrying it across switches', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sessionsAtom, [session, second])
    store.set(activeSessionIdAtom, 's1')
    render(<ChatView />)

    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '会话一的草稿' } })
    await waitFor(() => expect(input.value).toBe('会话一的草稿'))

    // 切到另一个会话：输入框必须是空的，而不是带着上一段话过去。
    store.set(activeSessionIdAtom, 's2')
    await waitFor(() => expect(input.value).toBe(''))

    fireEvent.change(input, { target: { value: '会话二的草稿' } })
    await waitFor(() => expect(input.value).toBe('会话二的草稿'))

    // 切回来：会话一自己的草稿还在。
    store.set(activeSessionIdAtom, 's1')
    await waitFor(() => expect(input.value).toBe('会话一的草稿'))
  })
})

describe('ChatView selection quotes', () => {
  it('shows quote chips, sends quotes with the turn and clears them after success', async () => {
    const { send } = installBridge()
    getDefaultStore().set(quoteDraftsStoreAtom, {
      s1: [
        {
          id: 'q1',
          text: '被引用的原文',
          role: 'assistant',
          turnId: 't0',
          turnNumber: 1,
        },
      ],
    })
    const { container } = render(<ChatView />)

    expect(await screen.findByText('被引用的原文')).toBeTruthy()
    expect(container.querySelector('.quote-chip')).not.toBeNull()

    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '解释一下' } })
    fireEvent.click(await screen.findByLabelText('发送'))

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        '解释一下',
        's1',
        [],
        [],
        undefined,
        undefined,
        [{ text: '被引用的原文', role: 'assistant', turnId: 't0', turnNumber: 1 }],
      ),
    )
    await waitFor(() => expect(container.querySelector('.quote-chip')).toBeNull())
    // 发出的用户气泡里保留引用块，不只留在输入区草稿里。
    expect(container.querySelector('.message-quote-text')?.textContent).toBe('被引用的原文')
  })

  it('allows sending a quote alone and asks Nioma to explain the quoted text', async () => {
    const { send } = installBridge()
    getDefaultStore().set(quoteDraftsStoreAtom, {
      s1: [{ id: 'q1', text: '只有引用没有正文', role: 'user', turnNumber: 2 }],
    })
    const { container } = render(<ChatView />)

    const button = (await waitFor(() => {
      const found = container.querySelector('.composer-send')
      expect(found).not.toBeNull()
      return found as HTMLButtonElement
    }))
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        '请围绕我引用的内容展开说明。',
        's1',
        [],
        [],
        undefined,
        undefined,
        [{ text: '只有引用没有正文', role: 'user', turnNumber: 2 }],
      ),
    )
  })

  it('quotes the whole message from the bubble action placed right of copy', async () => {
    installBridge()
    const chat = createSessionChat()
    chat.loaded = true
    chat.messages = [
      { id: 'u-t1', role: 'user', text: '用户提问', turnId: 't1' },
      { id: 'a-t1', role: 'assistant', text: '助手的回答全文', status: 'done', turnId: 't1' },
    ]
    getDefaultStore().set(sessionChatsAtom, new Map([['s1', chat]]))
    const { container } = render(<ChatView />)

    // 气泡操作条的顺序：复制 → 引用 → 分叉 → 重做。
    const assistantActions = container.querySelectorAll('.message-actions')[1]
    const labels = Array.from(assistantActions?.querySelectorAll('button') ?? []).map(
      (button) => button.getAttribute('aria-label'),
    )
    expect(labels).toEqual(['复制', '引用这条消息', '从这轮分叉', '重做这一轮'])

    const quoteButtons = screen.getAllByLabelText('引用这条消息')
    expect(quoteButtons).toHaveLength(2)
    fireEvent.click(quoteButtons[1]!)

    expect(container.querySelector('.quote-chip')?.textContent).toContain('助手的回答全文')
    expect(container.querySelector('.quote-chip-source')?.textContent).toContain('Nioma · 第 1 轮')
  })

  it('renders quoted excerpts restored from history', async () => {
    installBridge()
    const chat = createSessionChat()
    chat.loaded = true
    chat.messages = [
      {
        id: 'u-t1',
        role: 'user',
        text: '解释一下',
        turnId: 't1',
        quotes: [{ text: '历史回复里的原文', role: 'assistant', turnId: 't0', turnNumber: 1 }],
      },
      { id: 'a-t1', role: 'assistant', text: '好的', turnId: 't1', status: 'done' },
    ]
    getDefaultStore().set(sessionChatsAtom, new Map([['s1', chat]]))
    const { container } = render(<ChatView />)

    expect(container.querySelector('.message-quote-text')?.textContent).toBe('历史回复里的原文')
    expect(container.querySelector('.message-quote-source')?.textContent).toContain('Nioma · 第 1 轮')
  })
})

describe('ChatView attachments', () => {
  it('falls back to a removable file chip if the thumbnail fails', () => {
    const remove = vi.fn()
    render(<AttachmentChip sessionId="s1" onRemove={remove} attachment={{
      id: 'a1', name: 'shot', kind: 'image', mimeType: 'image/png', size: 20, source: 'paste', createdAt: 1,
    }} />)
    const image = screen.getByAltText('shot')
    expect(image.getAttribute('src')).toBe('nioma-media://attachment/s1/a1')
    fireEvent.error(image)
    expect(screen.getByText('shot')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '从本轮移除附件：shot' }))
    expect(remove).toHaveBeenCalledOnce()
  })

  it('renders a historical image alias once, in place, and previews the original ID', async () => {
    installBridge()
    const chat = createSessionChat()
    chat.loaded = true
    chat.messages = [{
      id: 'u-t1', role: 'user', turnId: 't1', text: '@「logo.png · 3」 这是啥',
      attachments: [{ id: 'logo3', name: 'logo.png', kind: 'image', mimeType: 'image/png',
        source: 'upload', size: 32, createdAt: 1 }],
    }]
    getDefaultStore().set(sessionChatsAtom, new Map([['s1', chat]]))
    const url = 'nioma-media://attachment/s1/logo3'
    const { container } = render(<ChatView />)
    expect((await screen.findByAltText('logo.png')).getAttribute('src')).toBe(url)
    expect(container.querySelector('.message.user .message-text')?.textContent).toBe(' 这是啥')
    expect(container.querySelector('.message-attachments')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '预览图片：logo.png' }))
    expect(await screen.findByRole('dialog', { name: '附件大图预览' })).toBeTruthy()
    const image = document.querySelector('.lightbox-image')!
    expect(image.getAttribute('src')).toBe(url)
    fireEvent.error(image)
    expect(screen.getByText(/无法读取这张图片/)).toBeTruthy()
    expect(window.nioma.attachments.preview).not.toHaveBeenCalled()
  })

  it('opens sent files in the side panel and reveals a dot folder in the project tree', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(projectsAtom, [{ id: 'p1', name: 'demo', root: '/tmp/project', createdAt: 1, updatedAt: 1 }])
    store.set(activeProjectIdAtom, 'p1')
    const chat = createSessionChat()
    chat.loaded = true
    chat.messages = [{
      id: 'u-t1', role: 'user', text: '@.husky 这是啥 @src/main.ts 对比 @「note.md」 @asset.png',
      attachments: [{ id: 'a1', name: 'note.md', kind: 'file', mimeType: 'text/plain',
        source: 'upload', size: 32, createdAt: 1 }],
    }]
    store.set(sessionChatsAtom, new Map([['s1', chat]]))
    store.set(sidePanelCollapsedAtom, true)
    store.set(sidePanelTabAtom, 'git')
    render(<><ChatView /><FilesTab /></>)
    const dir = await screen.findByLabelText('定位文件夹：.husky')
    expect(screen.getByAltText('asset.png').getAttribute('src')).toContain('nioma-media://')
    fireEvent.click(screen.getByLabelText('打开图片：asset.png'))
    expect(store.get(activePreviewIdAtom)).toBe('project\0p1\0asset.png')
    fireEvent.click(screen.getByLabelText('打开文件：note.md'))
    expect(store.get(activePreviewIdAtom)).toBe('attachment\0s1\0a1')
    expect(store.get(sidePanelCollapsedAtom)).toBe(false)
    fireEvent.click(screen.getByLabelText('打开文件：main.ts'))
    expect(store.get(activePreviewIdAtom)).toBe('project\0p1\0src/main.ts')
    fireEvent.click(dir)
    expect(store.get(sidePanelTabAtom)).toBe('files')
    expect(store.get(activePreviewIdAtom)).toBeNull()
    expect(await screen.findByText('pre-commit')).toBeTruthy()
    store.set(folderTargetAtom, null)
  })

  it('references project drops without copying files or granting directory access', async () => {
    const { send } = installBridge()
    const store = getDefaultStore()
    store.set(projectsAtom, [{ id: 'p1', name: 'demo', root: '/tmp/project', createdAt: 1, updatedAt: 1 }])
    store.set(activeProjectIdAtom, 'p1')
    store.set(draftsAtom, {})
    const list = window.nioma.attachments.list
    const { container } = render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    const files = [new File([], '.husky'), new File([], 'src/main.ts')]
    const items = files.map((_, i) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: !i }) }))
    fireEvent.drop(container.querySelector('.composer-card')!, { dataTransfer: { types: ['Files'], files, items } })
    await waitFor(() => expect(input.value).toBe('@src/main.ts @.husky '))
    await waitFor(() => expect(container.querySelectorAll('.mention-pill:not(.is-broken)')).toHaveLength(2))
    expect(list).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText('发送'))
    await waitFor(() => expect(send).toHaveBeenCalledWith('@src/main.ts @.husky', 's1', ['src/main.ts', '.husky'], []))
  })

  it('imports dropped files while a turn is streaming', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(draftsAtom, {})
    const chat = createSessionChat()
    chat.loaded = true
    chat.status = 'streaming'
    store.set(sessionChatsAtom, new Map([['s1', chat]]))
    const createFile = vi.fn(async (_sessionId: string, _data: string, name?: string) => ({
      id: 'f1',
      name: name || 'dropped-file',
      mimeType: 'text/plain',
      size: 5,
      kind: 'file' as const,
      source: 'upload' as const,
      createdAt: 1,
    }))
    window.nioma.attachments.createFile = createFile
    const { container } = render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    fireEvent.drop(container.querySelector('.composer-card')!, {
      dataTransfer: { types: ['Files'], files: [file], items: [{ kind: 'file' }] },
    })
    await waitFor(() => expect(input.value).toContain('@「notes.txt」'))
    expect(createFile).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('添加附件').hasAttribute('disabled')).toBe(false)
  })

  it('explains when a drop is refused during context compaction', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(draftsAtom, {})
    const chat = createSessionChat()
    chat.loaded = true
    chat.compacting = true
    store.set(sessionChatsAtom, new Map([['s1', chat]]))
    const createFile = vi.fn()
    window.nioma.attachments.createFile = createFile
    const { container } = render(<ChatView />)
    await screen.findByPlaceholderText(/正在压缩上下文/)
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    fireEvent.drop(container.querySelector('.composer-card')!, {
      dataTransfer: { types: ['Files'], files: [file], items: [{ kind: 'file' }] },
    })
    await waitFor(() => expect(
      store.get(notificationsAtom).some((item) => String(item.title).includes('正在压缩上下文，请稍后再添加文件或引用')),
    ).toBe(true))
    expect(createFile).not.toHaveBeenCalled()
  })

  it('keeps folder paths from the drop notification and protects the token', async () => {
    installBridge()
    render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    const { notifyAttachmentsChanged } = await import('../lib/attachments')
    notifyAttachmentsChanged('s1', [], ['/tmp/项目.目录'])
    await waitFor(() => expect(input.value).toContain('@「项目.目录」'))
    input.setSelectionRange(3, 3)
    fireEvent.click(input)
    expect(input.selectionStart).toBe(0)
    fireEvent.click(await screen.findByLabelText('发送'))
    await waitFor(() => expect(window.nioma.agent.send).toHaveBeenCalledWith('@"/tmp/项目.目录"', 's1', [], []))
  })

  it('adds a picked attachment to this turn and removes it again', async () => {
    installBridge()
    render(<ChatView />)

    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '阅读并总结' } })
    input.setSelectionRange(2, 2)
    fireEvent.click(await screen.findByLabelText('添加附件'))
    await waitFor(() => expect(input.value).toBe('阅读 @「note.md」 并总结'))
    const caret = input.value.indexOf('」') + 1
    input.setSelectionRange(caret, caret)
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('@「note.md」')
    // jsdom 不执行原生按键默认动作，模拟删除选区后的 input。
    fireEvent.change(input, { target: { value: input.value.slice(0, input.selectionStart) + input.value.slice(input.selectionEnd) } })
    expect(input.value).toBe('阅读  并总结')
    fireEvent.click(await screen.findByLabelText('发送'))
    await waitFor(() => expect(window.nioma.agent.send).toHaveBeenCalledWith('阅读  并总结', 's1', [], []))
  })

  it('pastes a clipboard image exposed only through clipboard items', async () => {
    installBridge()
    const createImage = vi.fn(async (_sessionId: string, _data: string, name?: string, mimeType?: string) => ({
      id: 'img1',
      name: name || 'pasted-image.png',
      mimeType: mimeType || 'image/png',
      size: 68,
      kind: 'image' as const,
      source: 'paste' as const,
      createdAt: 1,
    }))
    window.nioma.attachments.createImage = createImage
    const { container } = render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    const file = new File(['png-bytes'], 'clipboard.png', { type: 'image/png' })
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file, webkitGetAsEntry: () => null }],
        types: ['Files'],
        getData: () => '',
      },
    })
    await waitFor(() => expect(createImage).toHaveBeenCalledWith('s1', expect.any(String), 'clipboard.png', 'image/png'))
    await waitFor(() => expect(container.querySelector('[data-attachment-id="img1"]')).toBeTruthy())
  })

  it('normalizes clipboard images with formats the renderer cannot verify', async () => {
    installBridge()
    const createClipboardImage = vi.fn(async () => ({
      id: 'tif1',
      name: 'shot.tiff',
      mimeType: 'image/png',
      size: 68,
      kind: 'image' as const,
      source: 'paste' as const,
      createdAt: 1,
    }))
    window.nioma.attachments.createClipboardImage = createClipboardImage
    const createImage = vi.fn()
    window.nioma.attachments.createImage = createImage
    const { container } = render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    const file = new File(['tiff-bytes'], 'shot.tiff', { type: 'image/tiff' })
    fireEvent.paste(input, {
      clipboardData: {
        files: [file],
        items: [{ kind: 'file', type: 'image/tiff', getAsFile: () => file, webkitGetAsEntry: () => null }],
        types: ['Files'],
        getData: () => '',
      },
    })
    await waitFor(() => expect(createClipboardImage).toHaveBeenCalledWith('s1', 'shot.tiff'))
    expect(createImage).not.toHaveBeenCalled()
    await waitFor(() => expect(container.querySelector('[data-attachment-id="tif1"]')).toBeTruthy())
  })

  it('pastes files copied from the system clipboard', async () => {
    installBridge()
    const createClipboardFiles = vi.fn(async () => [{
      id: 'clip1',
      name: 'report.pdf',
      mimeType: 'application/pdf',
      size: 12,
      kind: 'file' as const,
      source: 'upload' as const,
      createdAt: 1,
    }])
    window.nioma.attachments.createClipboardFiles = createClipboardFiles as unknown as typeof window.nioma.attachments.createClipboardFiles
    const { container } = render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    fireEvent.paste(input, {
      clipboardData: {
        files: [],
        items: [],
        types: ['text/uri-list'],
        getData: (type: string) => (type === 'text/uri-list' ? 'file:///tmp/report.pdf' : 'report.pdf'),
      },
    })
    await waitFor(() => expect(createClipboardFiles).toHaveBeenCalledWith('s1'))
    await waitFor(() => expect(container.querySelector('[data-attachment-id="clip1"]')).toBeTruthy())
    expect(input.value).toContain('report.pdf')
  })

  it('falls back to the system clipboard image when paste data has no files or text', async () => {
    installBridge()
    const createClipboardImage = vi.fn(async () => ({
      id: 'img2',
      name: 'pasted-image.png',
      mimeType: 'image/png',
      size: 68,
      kind: 'image' as const,
      source: 'paste' as const,
      createdAt: 1,
    }))
    window.nioma.attachments.createClipboardImage = createClipboardImage
    const { container } = render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    fireEvent.paste(input, {
      clipboardData: { files: [], items: [], types: ['Files'], getData: () => '' },
    })
    await waitFor(() => expect(createClipboardImage).toHaveBeenCalledWith('s1'))
    await waitFor(() => expect(container.querySelector('[data-attachment-id="img2"]')).toBeTruthy())
  })

  it('opens the matching pasted-text attachment preview when its composer pill is clicked', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sidePanelCollapsedAtom, true)
    const createText = vi.fn()
      .mockResolvedValueOnce({
        id: 't1', name: 'pasted-text.md', mimeType: 'text/markdown', size: 4001,
        kind: 'file', source: 'paste', createdAt: 1,
      })
      .mockResolvedValueOnce({
        id: 't2', name: 'pasted-text.md', mimeType: 'text/markdown', size: 5001,
        kind: 'file', source: 'paste', createdAt: 2,
      })
    window.nioma.attachments.createText = createText
    const { container } = render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => 'a'.repeat(4001) } })
    await waitFor(() => expect(container.querySelector('[data-attachment-id="t1"]')).toBeTruthy())
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => 'b'.repeat(5001) } })
    await waitFor(() => expect(container.querySelector('[data-attachment-id="t2"]')).toBeTruthy())
    fireEvent.click(container.querySelector('[data-attachment-id="t2"]')!)
    expect(store.get(activePreviewIdAtom)).toBe('attachment\u0000s1\u0000t2')
    expect(store.get(sidePanelCollapsedAtom)).toBe(false)
  })

  it('sends one attachment ID even when referenced in two instructions', async () => {
    const { send } = installBridge()
    render(<ChatView />)
    const input = await screen.findByPlaceholderText(/输入任务/) as HTMLTextAreaElement
    fireEvent.click(await screen.findByLabelText('添加附件'))
    await waitFor(() => expect(input.value).toContain('@「note.md」'))
    const text = '阅读 @「note.md」 再总结 @「note.md」'
    fireEvent.change(input, { target: { value: text } })
    fireEvent.click(await screen.findByLabelText('发送'))
    await waitFor(() => expect(send).toHaveBeenCalledWith(text, 's1', [], ['a1']))
  })
})

describe('ChatView execution child lock', () => {
  const parent: SessionInfo = { ...session, id: 'parent-1', title: '主会话' }

  function child(patch: Partial<SessionInfo> = {}): SessionInfo {
    return {
      ...session,
      id: 'child-1',
      title: '子会话',
      origin: 'child',
      parentSessionId: 'parent-1',
      childWriteScope: 'project-write',
      ...patch,
    }
  }

  it('replaces the whole composer with a hint and a back-to-parent action', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sessionsAtom, [parent, child()])
    store.set(activeSessionIdAtom, 'child-1')
    store.set(draftsAtom, { 'child-1': '未发送的草稿' })
    const { container } = render(<ChatView />)

    expect(await screen.findByText(/此子会话由主会话派发，不接受追加指令/)).toBeTruthy()
    // 锁定时不残留任何可聚焦输入、工具栏、发送或拖放入口。
    expect(container.querySelector('textarea')).toBeNull()
    expect(container.querySelector('.composer-card')).toBeNull()
    expect(container.querySelector('.composer-toolbar')).toBeNull()
    expect(screen.queryByLabelText('发送')).toBeNull()
    expect(screen.queryByLabelText('停止')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '返回主会话' }))
    expect(store.get(activeSessionIdAtom)).toBe('parent-1')
    // 切换会话不会清掉锁定子会话原来的草稿。
    expect(store.get(draftsAtom)['child-1']).toBe('未发送的草稿')
  })

  it('uses the generic hint and hides the jump when the parent is gone', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sessionsAtom, [child({ parentSessionId: 'missing-parent' })])
    store.set(activeSessionIdAtom, 'child-1')
    render(<ChatView />)

    expect(await screen.findByText(/此子会话由主会话派发，不接受追加指令/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: '返回主会话' })).toBeNull()
    expect(screen.queryByRole('button', { name: '返回需求分析' })).toBeNull()
  })

  it('points an analysis execution child back to the analysis flow', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sessionsAtom, [{ ...parent, flow: 'analysis' }, child()])
    store.set(activeSessionIdAtom, 'child-1')
    render(<ChatView />)

    expect(
      await screen.findByText(/执行子会话不接受追加指令。如需调整任务，请修改执行计划并重新确认。/),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '返回需求分析' }))
    expect(store.get(activeSessionIdAtom)).toBe('parent-1')
  })

  it('keeps the composer for readonly child sessions with a scoped follow-up hint', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sessionsAtom, [parent, child({ childWriteScope: 'readonly' })])
    store.set(activeSessionIdAtom, 'child-1')
    render(<ChatView />)

    expect(await screen.findByPlaceholderText(/输入任务/)).toBeTruthy()
    expect(await screen.findByText('追问结果仅保留在当前会话')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '返回主会话' })).toBeNull()
  })

  it('keeps the stop action while a locked child is running', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sessionsAtom, [parent, child()])
    store.set(activeSessionIdAtom, 'child-1')
    const chat = createSessionChat()
    chat.loaded = true
    chat.status = 'streaming'
    store.set(sessionChatsAtom, new Map([['child-1', chat]]))
    render(<ChatView />)

    const stop = await screen.findByRole('button', { name: '停止运行' })
    fireEvent.click(stop)
    await waitFor(() => expect(window.nioma.agent.stop).toHaveBeenCalledWith('child-1'))
  })
})

describe('ChatView 模型切换限制（与主进程同一套校验）', () => {
  async function renderWith(overrides: {
    status?: SessionInfo['status']
    queued?: boolean
    pending?: boolean
  }) {
    installBridge()
    const store = getDefaultStore()
    const { pendingInteractionsAtom } = await import('../atoms/interaction-atoms')
    // 共享 store：先清掉上一条用例留下的排队与待处理状态。
    store.set(turnQueuesAtom, () => ({}))
    store.set(pendingInteractionsAtom, [])
    store.set(sessionsAtom, [{ ...session, status: overrides.status ?? 'idle' }])
    store.set(activeSessionIdAtom, session.id)
    if (overrides.queued) {
      store.set(turnQueuesAtom, () => ({
        [session.id]: { items: [{ id: 'q1', text: '排队的一条' }], paused: true },
      }))
    }
    if (overrides.pending) {
      store.set(pendingInteractionsAtom, [
        {
          interactionId: 'i1',
          kind: 'approval',
          approval: {
            sessionId: session.id,
            runId: 'r1',
            toolName: 'bash',
            command: 'rm -rf build',
            cwd: '/tmp/p',
            signature: 'sig',
            rule: { id: 'rm-recursive', title: '递归删除', reason: '递归删除会不可逆' },
            preview: [],
            timeoutMs: 1000,
            expiresAt: Date.now() + 60000,
          },
        } as never,
      ])
    }
    const { container } = render(<ChatView />)
    await waitFor(() => expect(container.querySelector('.model-trigger')).not.toBeNull())
    return container.querySelector('.model-trigger') as HTMLButtonElement
  }

  it('disables the model selector while the session is running', async () => {
    const trigger = await renderWith({ status: 'running' })
    expect(trigger.disabled).toBe(true)
  })

  it('disables the model selector while the queue has pending messages (even paused)', async () => {
    const trigger = await renderWith({ queued: true })
    expect(trigger.disabled).toBe(true)
  })

  it('disables the model selector while an interaction awaits approval', async () => {
    const trigger = await renderWith({ pending: true })
    expect(trigger.disabled).toBe(true)
  })

  it('keeps the model selector enabled when idle without queue or pending', async () => {
    const trigger = await renderWith({})
    expect(trigger.disabled).toBe(false)
  })

  it('opens the prompt picker on // and inserts the picked template without sending', async () => {
    const { send } = installBridge()
    getDefaultStore().set(projectsAtom, [
      { id: 'p1', name: 'Demo', root: '/tmp/demo', createdAt: 1, updatedAt: 1 },
    ])
    getDefaultStore().set(activeProjectIdAtom, 'p1')
    render(<ChatView />)
    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement

    fireEvent.change(input, { target: { value: '//周报' } })
    const option = await screen.findByRole('option', { name: /全局周报/ })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(getDefaultStore().get(draftsAtom).s1).toBe('整理本周提交'),
    )
    expect(option).toBeTruthy()
    expect(send).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox', { name: '插入提示词' })).toBeNull()
  })

  it('does not open the prompt picker inside urls or code fences', async () => {
    installBridge()
    render(<ChatView />)
    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement

    fireEvent.change(input, { target: { value: 'https://example.com/a' } })
    expect(screen.queryByRole('listbox', { name: '插入提示词' })).toBeNull()

    fireEvent.change(input, { target: { value: '```\n//周报' } })
    expect(screen.queryByRole('listbox', { name: '插入提示词' })).toBeNull()
  })
})


describe('ChatView 大型粘贴 / IME / 停止反馈（第十五轮）', () => {
  it('粘贴 10 万字符不截断、草稿完整并在切换会话后恢复', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(sessionsAtom, [session, second])
    store.set(activeSessionIdAtom, 's1')
    render(<ChatView />)
    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement
    const huge = '长文本测试内容'.repeat(15_000) + 'END-MARK' // > 100k 字符
    expect(huge.length).toBeGreaterThan(100_000)
    fireEvent.change(input, { target: { value: huge } })
    await waitFor(() => expect(input.value).toBe(huge))
    await waitFor(() => expect(store.get(draftsAtom).s1).toBe(huge))
    // 切到另一个会话再切回来：原文完整保留，不被截断或覆盖。
    store.set(activeSessionIdAtom, 's2')
    await waitFor(() => expect(input.value).toBe(''))
    store.set(activeSessionIdAtom, 's1')
    await waitFor(() => expect(input.value).toBe(huge))
    expect(input.value.length).toBe(huge.length)
  })

  it('中文输入法组合期间按 Enter 不发送，组合结束正文进入草稿', async () => {
    const { send } = installBridge()
    render(<ChatView />)
    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'ni' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(send).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input, { data: '你' })
    fireEvent.change(input, { target: { value: '你好' } })
    await waitFor(() => expect(getDefaultStore().get(draftsAtom).s1).toBe('你好'))
    expect(input.value).toBe('你好')
    expect(send).not.toHaveBeenCalled()
  })

  it('连按两次 Esc 仅停止当前会话', async () => {
    installBridge()
    const store = getDefaultStore()
    const chat = createSessionChat()
    chat.loaded = true
    chat.status = 'streaming'
    store.set(sessionChatsAtom, new Map([['s1', chat]]))
    render(<ChatView />)
    await screen.findByLabelText('停止')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(window.nioma.agent.stop).not.toHaveBeenCalled()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(window.nioma.agent.stop).toHaveBeenCalledWith('s1')
  })

  it('点击停止立即禁用按钮并显示停止中，不等终态事件', async () => {
    installBridge()
    const store = getDefaultStore()
    const chat = createSessionChat()
    chat.loaded = true
    chat.status = 'streaming'
    store.set(sessionChatsAtom, new Map([['s1', chat]]))
    let release: () => void = () => undefined
    const stopPending = new Promise<void>((resolve) => {
      release = resolve
    })
    const stop = vi.mocked(window.nioma.agent.stop)
    stop.mockImplementationOnce(() => stopPending)
    render(<ChatView />)
    const stopButton = await screen.findByLabelText('停止')
    fireEvent.click(stopButton)
    await waitFor(() => expect(stop).toHaveBeenCalled())
    // 立即反馈：按钮禁用、aria 标签变为正在停止。
    const stopping = await screen.findByLabelText('正在停止')
    expect((stopping as HTMLButtonElement).disabled).toBe(true)
    expect(stopping.getAttribute('aria-busy')).toBe('true')
    release()
  })
})
