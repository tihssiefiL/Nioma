// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { MessageAvatar } from './MessageAvatar'

/**
 * 头像只有两个职责：分出说话人、别打扰读屏。
 *
 * 布局（26px、贴哪一边）由 CSS 负责，这里只断言标记：助手是图标的牛头图，
 * 用户是人像字形，两块都 aria-hidden。
 */

afterEach(cleanup)

describe('MessageAvatar', () => {
  it('助手用应用图标，整块对读屏隐藏', () => {
    const { container } = render(<MessageAvatar role="assistant" />)
    const wrapper = container.firstElementChild as HTMLElement
    expect(wrapper.className).toBe('message-avatar is-assistant')
    expect(wrapper.getAttribute('aria-hidden')).toBe('true')

    const img = wrapper.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('alt')).toBe('')
    // Vite 把图片导入换成 URL，空 src 就说明资源没接上。
    expect(img?.getAttribute('src')).toBeTruthy()
  })

  it('用户用中性人像字形，而不是图标', () => {
    const { container } = render(<MessageAvatar role="user" />)
    const wrapper = container.firstElementChild as HTMLElement
    expect(wrapper.className).toBe('message-avatar is-user')
    expect(wrapper.getAttribute('aria-hidden')).toBe('true')
    expect(wrapper.querySelector('img')).toBeNull()
    expect(wrapper.querySelector('svg')).not.toBeNull()
  })
})
