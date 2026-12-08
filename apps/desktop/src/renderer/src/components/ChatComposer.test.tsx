// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ChannelPublic, SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { sessionChatsAtom } from '../atoms/chat-atoms'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { ChatView } from './ChatView'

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
        // @ 引用需要项目文件树；不绑定项目时 picker 不会打开。
        tree: vi.fn(async () => [
          { name: 'main.ts', path: 'src/main.ts', type: 'file' },
        ]),
        onChanged: vi.fn(() => () => undefined),
      },
      attachments: {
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
        list: vi.fn(async () => []),
        onChanged: vi.fn(() => () => undefined),
      },
      diagnostics: { get: vi.fn(async () => null) },
      memory: { list: vi.fn(async () => []) },
      schedule: { onChanged: vi.fn(() => () => undefined) },
    },
  })
  return { send, stop }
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
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('ChatView composer', () => {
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

  it('sends the typed task through the bridge', async () => {
    const { send } = installBridge()
    render(<ChatView />)

    const input = await screen.findByPlaceholderText(/输入任务/)
    fireEvent.change(input, { target: { value: '帮我修一下启动' } })

    const button = await screen.findByLabelText('发送')
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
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
  it('surfaces a send failure and does not keep the text as pending input', async () => {
    const { send } = installBridge()
    send.mockRejectedValueOnce(new Error('网关 502'))
    render(<ChatView />)

    const input = (await screen.findByPlaceholderText(/输入任务/)) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '发不出去的任务' } })
    fireEvent.click(await screen.findByLabelText('发送'))

    // 失败原因必须留在对话区，而不是静默消失。
    expect(await screen.findByText('网关 502')).toBeTruthy()
    // 输入框在提交时就清空了：这是既有行为，测试要如实锁住，
    // 以免以后误以为「失败保留草稿」才是对的。
    await waitFor(() => expect(input.value).toBe(''))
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

    fireEvent.click(stopButton)
    await waitFor(() => expect(stop).toHaveBeenCalled())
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

describe('ChatView attachments', () => {
  it('adds a picked attachment to this turn and removes it again', async () => {
    installBridge()
    render(<ChatView />)

    await screen.findByPlaceholderText(/输入任务/)
    fireEvent.click(await screen.findByLabelText('添加附件'))

    // 选中的附件进入本轮清单。
    expect(await screen.findByText(/note\.md/)).toBeTruthy()

    fireEvent.click(screen.getByLabelText('从本轮移除附件：note.md'))

    // 移除后不再出现在清单里，也不该把空壳留在输入区。
    await waitFor(() => expect(screen.queryByText(/note\.md/)).toBeNull())
  })
})
