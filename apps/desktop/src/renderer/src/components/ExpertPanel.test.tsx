// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ExpertProfile } from '@nioma/protocol'
import { ConfirmHost } from '../ui'
import { ExpertPanel } from './ExpertPanel'

function makeExpert(overrides: Partial<ExpertProfile>): ExpertProfile {
  return {
    id: 'e1',
    name: '前端与交互专家',
    description: '评估界面改动面',
    systemPrompt: '先读项目事实再判断。',
    capabilities: ['frontend', 'ui'],
    limitations: [],
    allowedTools: ['read', 'grep'],
    writeScope: 'readonly',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

const builtin = makeExpert({ id: 'builtin-frontend', builtin: true })
const custom = makeExpert({
  id: 'custom-1',
  name: '我的专家',
  description: '我们团队自己的角色',
  builtin: false,
  enabled: false,
})

function installBridge() {
  const save = vi.fn(async (input: unknown) => input)
  const remove = vi.fn(async () => undefined)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      analysis: {
        experts: {
          list: vi.fn(async () => [builtin, custom]),
          save,
          remove,
        },
      },
    },
  })
  return { save, remove }
}

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('ExpertPanel', () => {
  it('lists builtin and custom experts with their state', async () => {
    installBridge()
    render(<ExpertPanel />)

    expect(await screen.findByText('前端与交互专家')).toBeTruthy()
    expect(screen.getByText('我的专家')).toBeTruthy()
    // 内置角色有标记，且不提供删除；自定义角色有删除。
    expect(screen.getByText('内置')).toBeTruthy()
    expect(screen.getByText('已停用')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '删除' })).toHaveLength(1)
  })

  it('toggles a builtin expert by saving the same fields with enabled flipped', async () => {
    const { save } = installBridge()
    render(<ExpertPanel />)
    await screen.findByText('前端与交互专家')

    fireEvent.click(screen.getByLabelText('前端与交互专家 是否可被选择'))

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      id: 'builtin-frontend',
      name: '前端与交互专家',
      enabled: false,
    })
  })

  it('edits a builtin role and keeps its tool list read-only', async () => {
    const { save } = installBridge()
    render(<ExpertPanel />)
    await screen.findByText('前端与交互专家')

    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!)
    const nameField = await screen.findByLabelText('名称')
    fireEvent.change(nameField, { target: { value: '界面与交互专家' } })
    // 内置模板的工具集不可改：选项存在但禁用，避免在设置里配出一个会被宿主剔掉的名单。
    expect(screen.getByLabelText('web_search')).toBeTruthy()
    expect((screen.getByLabelText('web_search') as HTMLInputElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      id: 'builtin-frontend',
      name: '界面与交互专家',
    })
  })

  it('asks before deleting a custom expert', async () => {
    const { remove } = installBridge()
    render(
      <>
        <ExpertPanel />
        <ConfirmHost />
      </>,
    )
    await screen.findByText('我的专家')

    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('删除「我的专家」？')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))

    await waitFor(() => expect(remove).toHaveBeenCalledWith('custom-1'))
  })
})
