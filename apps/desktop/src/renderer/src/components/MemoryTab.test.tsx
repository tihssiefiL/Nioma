// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  await waitFor(() => expect(add).toHaveBeenCalledWith({ text: '按周汇总', source: 'user', sessionId: 'a' }))
})
