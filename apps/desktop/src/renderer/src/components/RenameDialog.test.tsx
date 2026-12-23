// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RenameDialog } from './RenameDialog'

afterEach(() => {
  cleanup()
})

describe('RenameDialog', () => {
  it('keeps 保存 disabled until the name actually changes', () => {
    render(
      <RenameDialog
        open
        title="重命名会话"
        label="会话名称"
        initialValue="原对话"
        onClose={() => undefined}
        onRename={async () => undefined}
      />,
    )

    const submit = screen.getByRole('button', { name: '保存' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '   ' } })
    expect(submit.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新名字' } })
    expect(submit.disabled).toBe(false)
  })

  it('saves the trimmed name and closes on success', async () => {
    const onRename = vi.fn(async () => undefined)
    const onClose = vi.fn()
    render(
      <RenameDialog
        open
        title="重命名项目"
        label="项目名称"
        initialValue="Demo"
        onClose={onClose}
        onRename={onRename}
      />,
    )

    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '  Nioma  文档  ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onRename).toHaveBeenCalledWith('Nioma 文档'))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('surfaces the failure and stays open so the user can retry', async () => {
    const onRename = vi.fn(async () => {
      throw new Error('SESSION_TITLE: 会话名称不能为空')
    })
    const onClose = vi.fn()
    render(
      <RenameDialog
        open
        title="重命名会话"
        label="会话名称"
        initialValue="原对话"
        onClose={onClose}
        onRename={onRename}
      />,
    )

    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新名字' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('会话名称不能为空'))
    expect(onClose).not.toHaveBeenCalled()
  })
})
