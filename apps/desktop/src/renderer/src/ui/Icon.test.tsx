// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Icon, IconPicker } from './Icon'

afterEach(cleanup)

function Demo() {
  const [icon, setIcon] = useState('clock')
  return <><Icon name={icon} badge /><IconPicker value={icon} onChange={setIcon} /></>
}

it('previews keyboard selections and a custom grapheme, reverting to clock on clear', () => {
  render(<Demo />)
  fireEvent.keyDown(screen.getByRole('radio', { name: '时钟' }), { key: 'ArrowRight' })
  expect(screen.getByRole('radio', { name: '新闻' })).toBe(document.activeElement)
  expect(screen.getByRole('img', { name: '新闻' })).toBeTruthy()
  const input = screen.getByLabelText('自定义 Emoji')
  fireEvent.change(input, { target: { value: '🔥🔥' } })
  expect(screen.getByRole('alert')).toBeTruthy()
  fireEvent.change(input, { target: { value: '👩🏽‍💻' } })
  expect(screen.getByRole('img', { name: '👩🏽‍💻' })).toBeTruthy()
  fireEvent.change(input, { target: { value: '' } })
  expect(screen.getByRole('radio', { name: '时钟' }).getAttribute('aria-checked')).toBe('true')
})

it('disables both the presets and the custom field', () => {
  const change = vi.fn()
  render(<IconPicker value="news" onChange={change} disabled />)
  fireEvent.click(screen.getByRole('radio', { name: '代码' }))
  expect(change).not.toHaveBeenCalled()
  expect(screen.getByLabelText('自定义 Emoji').hasAttribute('disabled')).toBe(true)
})
