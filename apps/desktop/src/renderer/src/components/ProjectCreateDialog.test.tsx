// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ProjectInfo } from '@nioma/protocol'
import { ProjectCreateDialog } from './ProjectCreateDialog'

const project: ProjectInfo = {
  id: 'p1',
  name: 'nioma-demo',
  root: 'C:\\Users\\demo\\.nioma\\projects\\nioma-demo',
  createdAt: 1,
  updatedAt: 1,
}

const DEFAULT_PARENT = 'C:\\Users\\demo\\.nioma\\projects'

function installBridge(overrides: Partial<Record<'pickParent' | 'create', unknown>> = {}) {
  const defaultParent = vi.fn(async () => DEFAULT_PARENT)
  const pickParent = vi.fn(async () => ({ token: 't1', path: 'C:\\work' }))
  const create = vi.fn(async () => project)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      projects: {
        defaultParent,
        pickParent: overrides.pickParent ?? pickParent,
        create: overrides.create ?? create,
      },
    },
  })
  return { defaultParent, pickParent, create }
}

function typeName(value: string): void {
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value } })
}

afterEach(() => {
  cleanup()
})

describe('ProjectCreateDialog', () => {
  it('creates in the default location when only a name is given', async () => {
    const { create } = installBridge()
    const onCreated = vi.fn()
    render(<ProjectCreateDialog open onClose={() => undefined} onCreated={onCreated} />)

    // 默认位置在打开时取回来：用户能看到项目会建在哪。
    await waitFor(() => expect(screen.getByText(DEFAULT_PARENT)).toBeDefined())
    expect(screen.getByText('位置（默认）')).toBeDefined()

    typeName('nioma-demo')
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(project))
    // 没有位置就没有 token：主进程据此落到默认目录。
    expect(create).toHaveBeenCalledWith({ name: 'nioma-demo' })
  })

  it('keeps 创建 disabled until a name exists', () => {
    installBridge()
    render(<ProjectCreateDialog open onClose={() => undefined} onCreated={() => undefined} />)

    const submit = screen.getByRole('button', { name: '创建' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    typeName('   ')
    expect(submit.disabled).toBe(true)

    typeName('nioma-demo')
    expect(submit.disabled).toBe(false)
  })

  it('passes the picked token when a location is chosen', async () => {
    const { create } = installBridge()
    render(<ProjectCreateDialog open onClose={() => undefined} onCreated={() => undefined} />)

    typeName('nioma-demo')
    fireEvent.click(screen.getByRole('button', { name: '选择位置' }))
    await waitFor(() => expect(screen.getByText('C:\\work')).toBeDefined())
    expect(screen.getByText('位置')).toBeDefined()
    // 所选文件夹直接作为项目目录：不能再暗示会再拼一层同名文件夹。
    expect(screen.getByText('所选文件夹直接作为项目目录，项目名称仅用于显示。')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'nioma-demo', token: 't1' }))
  })

  it('can fall back to the default location after picking one', async () => {
    const { create } = installBridge()
    render(<ProjectCreateDialog open onClose={() => undefined} onCreated={() => undefined} />)

    typeName('nioma-demo')
    fireEvent.click(screen.getByRole('button', { name: '选择位置' }))
    await waitFor(() => expect(screen.getByText('C:\\work')).toBeDefined())

    // 改主意：用回默认位置，token 不再带上。
    fireEvent.click(screen.getByRole('button', { name: '用默认' }))
    await waitFor(() => expect(screen.getByText('位置（默认）')).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'nioma-demo' }))
  })

  it('shows the handler message without the IPC wrapper when creation fails', async () => {
    installBridge({
      create: vi.fn(async () => {
        throw new Error("Error invoking remote method 'projects:create': Error: 「nioma-demo」已存在")
      }),
    })
    render(<ProjectCreateDialog open onClose={() => undefined} onCreated={() => undefined} />)

    typeName('nioma-demo')
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('「nioma-demo」已存在')
  })
})
