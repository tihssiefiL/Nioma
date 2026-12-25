// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import { projectsAtom } from '../atoms/project-atoms'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryTab } from './MemoryTab'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('defaults an unbound conversation to private memory and excludes other sessions', async () => {
  const list = vi.fn(async () => [
    { id: '1', text: '当前内容', confidence: 1, sessionId: 'a' },
    { id: '2', text: '其他内容', confidence: 1, sessionId: 'b' },
    { id: '3', text: '共享内容', confidence: 1 },
  ])
  const add = vi.fn()
  vi.stubGlobal('nioma', { memory: { list, add, onChanged: () => () => {} } })
  render(<MemoryTab sessionId="a" projectId={null} />)
  await screen.findByText('当前内容')
  expect(list).toHaveBeenCalledWith('a')
  expect(screen.queryByText('其他内容')).toBeNull()
  expect(screen.getByText('共享内容')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('记忆内容'), { target: { value: '按周汇总' } })
  fireEvent.click(screen.getByText('添加'))
  await waitFor(() => expect(add).toHaveBeenCalledWith({ text: '按周汇总', source: 'user', scope: 'session', sessionId: 'a' }))
})

it('旧版无作用域推断记忆在面板里单独成组，确认后才归属到项目或全局', async () => {
  const list = vi.fn(async () => [
    { id: 'old', text: '仅项目 A 使用 Bun', source: 'inferred', confidence: 0.6, legacyInferred: true },
  ])
  const add = vi.fn()
  const update = vi.fn(async () => ({}))
  const remove = vi.fn(async () => undefined)
  vi.stubGlobal('nioma', {
    memory: { list, add, update, remove, onChanged: () => () => {} },
  })
  getDefaultStore().set(projectsAtom, [{ id: 'p1', name: '项目A', root: '/tmp/a' } as never])
  render(<MemoryTab sessionId="a" projectId="p1" />)
  await screen.findByText('待确认的旧版推断记忆')
  expect(screen.getByText('仅项目 A 使用 Bun')).toBeTruthy()
  // 待确认条目不在「全局记忆」分组里重复出现
  expect(screen.getAllByText('仅项目 A 使用 Bun')).toHaveLength(1)

  fireEvent.click(screen.getByText('归到本项目'))
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith('old', { projectId: 'p1', legacyInferred: false }, 'a'),
  )

  fireEvent.click(screen.getByText('保留为全局'))
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith('old', { legacyInferred: false }, 'a'),
  )
})

it('删除会话私有记忆时带上会话上下文，让主进程校验可见范围', async () => {
  const list = vi.fn(async () => [
    { id: 'private', text: '本会话私有', source: 'user', confidence: 1, sessionId: 'a' },
  ])
  const remove = vi.fn(async () => undefined)
  vi.stubGlobal('nioma', {
    memory: { list, add: vi.fn(), update: vi.fn(), remove, onChanged: () => () => {} },
  })
  render(<MemoryTab sessionId="a" projectId={null} />)
  await screen.findByText('本会话私有')
  fireEvent.click(screen.getByText('删除'))
  await waitFor(() => expect(remove).toHaveBeenCalledWith('private', 'a'))
})
