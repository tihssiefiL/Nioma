// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { ChannelPublic, SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { sessionChatsAtom } from '../atoms/chat-atoms'
import { activeSessionIdAtom, sessionsAtom } from '../atoms/session-atoms'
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
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      channels: { list: vi.fn(async () => options.channels) },
      session: {
        list: vi.fn(async () => [session]),
        history: vi.fn(async () => []),
        setChannel: vi.fn(async () => session),
        setMcp: vi.fn(async () => session),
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
        stop: vi.fn(async () => undefined),
        pending: vi.fn(async () => []),
        poll: vi.fn(async () => []),
        context: vi.fn(async () => ({})),
      },
      mcp: { list: vi.fn(async () => ({ servers: [], sessionChoices: [] })) },
      files: { tree: vi.fn(async () => []), onChanged: vi.fn(() => () => undefined) },
      attachments: {
        generatedTree: vi.fn(async () => []),
        list: vi.fn(async () => []),
        onChanged: vi.fn(() => () => undefined),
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
  return { send }
}

beforeEach(() => {
  const store = getDefaultStore()
  // jotai 的默认 store 在同一文件内跨用例共享：不清空会话缓存，上一轮用例
  // 发送后留下的 streaming 状态会串到下一条用例里。
  store.set(sessionChatsAtom, new Map())
  store.set(sessionsAtom, [session])
  store.set(activeSessionIdAtom, 's1')
  store.set(projectsAtom, [])
  store.set(activeProjectIdAtom, null)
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
