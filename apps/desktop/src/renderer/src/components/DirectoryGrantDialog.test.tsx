// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { DirectoryGrantPreviewItem, DirectoryGrantRequestView } from '@nioma/protocol'
import { DirectoryGrantDialog } from './DirectoryGrantDialog'

const request: DirectoryGrantRequestView = {
  id: 'req-1',
  sessionId: 's1',
  runId: 'r1',
  purpose: '检查多个仓库的依赖',
  mode: 'write',
  scope: 'turn',
  files: ['package.json', 'bun.lock'],
  candidates: [
    { id: 'p1', name: 'Demo', root: '/proj/demo' },
    { id: 'p2', name: 'Other', root: '/proj/other', archived: true },
  ],
  createdAt: 1,
  expiresAt: 2,
}

function installBridge(overrides: {
  preview?: (roots: string[], mode: string) => Promise<DirectoryGrantPreviewItem[]>
} = {}) {
  let requested: ((req: DirectoryGrantRequestView) => void) | null = null
  const respond = vi.fn(async () => true)
  const preview =
    overrides.preview ??
    vi.fn(async (roots: string[]) =>
      roots.map((root) => ({
        root,
        requestedMode: 'write' as const,
        mode: root === '/proj/demo' ? ('read' as const) : ('write' as const),
        projects: root === '/proj/demo' ? [{ id: 'p1', name: 'Demo', root, relation: 'root' as const }] : [],
        ...(root === '/proj/demo'
          ? {
              protection: {
                reason: 'project-root' as const,
                projects: [{ id: 'p1', name: 'Demo', root, relation: 'root' as const }],
                message: '命中已登记项目「Demo」（/proj/demo），Chat 对已登记项目最多只读',
                confirmable: false,
              },
            }
          : {}),
      })),
    )
  const list = vi.fn(async () => [] as unknown[])
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      grants: {
        preview,
        respond,
        pick: vi.fn(async () => ({ roots: [] })),
        list,
        onRequested: (listener: (req: DirectoryGrantRequestView) => void) => {
          requested = listener
          return () => {}
        },
        onSettled: () => () => {},
        onChanged: () => () => {},
      },
    },
  })
  return {
    respond,
    preview,
    emitRequest: (req: DirectoryGrantRequestView = request) => requested?.(req),
  }
}

/** 不限定文件集合的请求：只有这种才允许选读写。 */
const requestWrite: DirectoryGrantRequestView = { ...request, id: 'req-write', files: undefined }

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('DirectoryGrantDialog（B1 / B1.1）', () => {
  it('展示申请用途、候选项目真实路径与仅限访问的文件', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)
    bridge.emitRequest()

    expect(await screen.findByText(/检查多个仓库的依赖/)).toBeTruthy()
    expect(screen.getByText('/proj/demo')).toBeTruthy()
    expect(screen.getByText(/package.json、bun.lock/)).toBeTruthy()
    expect(screen.getByText(/Other（已归档）/)).toBeTruthy()
  })

  it('选中目录后显示实际权限：命中已登记项目只读', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)
    bridge.emitRequest()

    fireEvent.click(await screen.findByRole('checkbox', { name: /Demo/ }))
    expect(await screen.findByText(/实际权限：只读/)).toBeTruthy()
    expect(screen.getByText(/Chat 对已登记项目最多只读/)).toBeTruthy()
    // 限定文件集合的请求只能是只读：预览按只读询问。
    expect(bridge.preview).toHaveBeenCalledWith(['/proj/demo'], 'read', false)
  })

  it('授权时把所选目录、权限、有效期交给主进程', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)
    bridge.emitRequest()

    fireEvent.click(await screen.findByRole('checkbox', { name: /Demo/ }))
    fireEvent.click(screen.getByRole('button', { name: '授权所选目录' }))

    await waitFor(() =>
      expect(bridge.respond).toHaveBeenCalledWith('req-1', {
        decision: 'approved',
        roots: ['/proj/demo'],
        mode: 'read',
        scope: 'turn',
      }),
    )
  })

  it('仅限文件时只显示只读说明，不出现读写选项', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)
    bridge.emitRequest()

    expect(await screen.findByText(/只读：仅读取上面列出的文件/)).toBeTruthy()
    expect(screen.queryByRole('radio', { name: /读写/ })).toBeNull()
    expect(screen.getByText(/不会读取所在目录的其他文件/)).toBeTruthy()
  })

  it('取消请求：按 cancelled 答复，不产生任何授权', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)
    bridge.emitRequest()

    fireEvent.click(await screen.findByRole('button', { name: '取消' }))
    await waitFor(() => expect(bridge.respond).toHaveBeenCalledWith('req-1', { decision: 'cancelled' }))
  })

  it('未选中任何目录时不提交，并提示至少选一个', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)
    bridge.emitRequest()

    fireEvent.click(await screen.findByRole('button', { name: '授权所选目录' }))
    expect(await screen.findByText(/至少选择一个目录/)).toBeTruthy()
    expect(bridge.respond).not.toHaveBeenCalled()
  })

  it('点弹层外部或按 Esc 不会把授权请求默认拒绝', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)
    bridge.emitRequest()
    await screen.findByText(/检查多个仓库的依赖/)

    const backdrop = document.querySelector('.ui-modal-backdrop') as HTMLElement
    expect(backdrop).toBeTruthy()
    fireEvent.mouseDown(backdrop)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyDown(window, { key: 'Escape' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(bridge.respond).not.toHaveBeenCalled()
    // 弹层仍在：用户还得继续选择或明确点「取消」。
    expect(screen.getByText(/检查多个仓库的依赖/)).toBeTruthy()
  })

  it('写模式下勾选未登记 Git 仓库确认后会带上确认字段', async () => {
    const bridge = installBridge()
    render(<DirectoryGrantDialog />)

    bridge.emitRequest(requestWrite)
    fireEvent.click(await screen.findByRole('checkbox', { name: /Demo/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /未登记的 Git 仓库/ }))
    fireEvent.click(screen.getByRole('button', { name: '授权所选目录' }))

    await waitFor(() =>
      expect(bridge.respond).toHaveBeenCalledWith('req-write', {
        decision: 'approved',
        roots: ['/proj/demo'],
        mode: 'write',
        scope: 'turn',
        confirmUnregisteredGit: true,
      }),
    )
  })
})
