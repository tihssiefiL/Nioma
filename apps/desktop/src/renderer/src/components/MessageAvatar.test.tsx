// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import apricotSmile from '../assets/apricot-smile.svg'
import mintCalf from '../assets/mint-calf.svg'
import { MessageAvatar } from './MessageAvatar'

afterEach(cleanup)

describe('MessageAvatar', () => {
  it.each([
    { role: 'assistant', name: '薄荷小牛', src: mintCalf },
    { role: 'user', name: '橙色笑脸', src: apricotSmile },
  ] as const)('$role 使用$name，头像不重复朗读或触发拖拽', ({ role, src }) => {
    const { getByAltText } = render(<MessageAvatar role={role} />)
    const avatar = getByAltText('')
    expect(avatar.getAttribute('src')).toBe(src)
    expect(avatar.getAttribute('aria-hidden')).toBe('true')
    expect(avatar.draggable).toBe(false)
  })
})
