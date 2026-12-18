// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { ThinkingBlock, ToolStepsBlock } from './ToolActivity'

afterEach(cleanup)

it('shows decorative icons for built-in and external tools', () => {
  const steps = ['Glob', 'grep', 'Read', 'external'].map(name => ({
    id: name, name, input: {}, status: 'running' as const,
  }))
  const { container } = render(<ToolStepsBlock streaming steps={steps} />)
  expect(container.querySelectorAll('.step-name svg[aria-hidden="true"]')).toHaveLength(4)
})

it('follows streaming text until scrolled up and resumes at the bottom', () => {
  const block = (thinking: string) => (
    <ThinkingBlock
      message={{ id: '1', role: 'assistant', text: '', thinking }}
      streaming
      busy={false}
      onLoad={() => {}}
    />
  )
  const { getByText, rerender } = render(block('a'))
  const node = getByText('a')
  let height = 400
  Object.defineProperties(node, {
    clientHeight: { value: 320 },
    scrollHeight: { get: () => height },
  })
  rerender(block('ab'))
  expect(node.scrollTop).toBe(400)
  fireEvent.scroll(node, { target: { scrollTop: 20 } })
  height = 500
  rerender(block('abc'))
  expect(node.scrollTop).toBe(20)
  fireEvent.scroll(node, { target: { scrollTop: 180 } })
  height = 600
  rerender(block('abcd'))
  expect(node.scrollTop).toBe(600)
})
