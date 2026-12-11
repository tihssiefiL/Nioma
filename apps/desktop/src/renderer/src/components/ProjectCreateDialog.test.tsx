// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ProjectInfo } from '@nioma/protocol'
import { ProjectCreateDialog } from './ProjectCreateDialog'

const project: ProjectInfo = {
  id: 'p1',
  name: 'nioma-demo',
  root: 'C:\\work\\nioma-demo',
  createdAt: 1,
  updatedAt: 1,
}

function installBridge(overrides: Partial<Record<'pickParent' | 'create', unknown>> = {}) {
  const pickParent = vi.fn(async () => ({ token: 't1', path: 'C:\\work' }))
  const create = vi.fn(async () => project)
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      projects: {
        pickParent: overrides.pickParent ?? pickParent,
        create: overrides.create ?? create,
      },
    },
  })
  return { pickParent, create }
}

afterEach(() => {
  cleanup()
})

describe('ProjectCreateDialog', () => {
  it('keeps 创建 disabled until both a name and a location exist', () => {
    installBridge()
    render(<ProjectCreateDialog open onClose={() => undefined} onCreated={() => undefined} />)

    const submit = screen.getByRole('button', { name: '创建' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: 'nioma-demo' } })
    // 只有名称还不够：目录是在所选位置下建的。
    expect(submit.disabled).toBe(true)
  })

  it('creates the project with the picked token and reports it back', async () => {
    const { create } = installBridge()
    const onCreated = vi.fn()
    const onClose = vi.fn()
    render(<ProjectCreateDialog open onClose={onClose} onCreated={onCreated} />)

    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: ' nioma-demo ' } })
    fireEvent.click(screen.getByRole('button', { name: '选择位置' }))
    await waitFor(() => expect(screen.getByText('C:\\work')).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(project))
    // 名称由主进程 trim 前原样传递，位置只传 token。
    expect(create).toHaveBeenCalledWith({ name: ' nioma-demo ', token: 't1' })
    expect(onClose).toHaveBeenCalled()
  })

  it('shows the handler message without the IPC wrapper when creation fails', async () => {
    installBridge({
      create: vi.fn(async () => {
        throw new Error("Error invoking remote method 'projects:create': Error: 「nioma-demo」已存在")
      }),
    })
    render(<ProjectCreateDialog open onClose={() => undefined} onCreated={() => undefined} />)

    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: 'nioma-demo' } })
    fireEvent.click(screen.getByRole('button', { name: '选择位置' }))
    await waitFor(() => expect(screen.getByText('C:\\work')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('「nioma-demo」已存在')
  })
})
